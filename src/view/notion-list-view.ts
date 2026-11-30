/**
 * The `notion-table` Bases view: renders query results as a Notion-style table
 * with hover OPEN buttons, colored pills, inline editing, and a select editor
 * for pill cells. Re-renders from scratch on every `onDataUpdated`.
 */
import {
	BasesEntry,
	BasesPropertyId,
	BasesView,
	BooleanValue,
	FileValue,
	LinkValue,
	Notice,
	NumberValue,
	Platform,
	QueryController,
	TFile,
	MarkdownRenderer,
	setIcon,
} from 'obsidian';
import { LOG_PREFIX, NOTION_LIST_VIEW } from '../constants';
import { PinnedColors, applyPillColor, colorByName, resolvePillColor, resolvePillOpacity } from '../lib/colors';
import { PillDetection, computePillProps, parsePinnedColors, pillLabel } from '../lib/pills';
import { buildFolderGroups, buildGroupTree, countEntries, GroupNode, hideSoleTopLevelFolder, isGroupedByFolder } from '../lib/groups';
import { getPropertyIcon, getPropertyMetaType, isEditableProp, propBareName } from '../lib/property-types';
import { syncPillColorToPrettyProperties } from '../lib/pretty-properties-sync';
import { renamePillValue } from '../lib/rename';
import { TitleIconConfig, readTitleIconConfig, renderTitleIcon } from '../lib/title-icon';
import { isNullish, valueToStrings } from '../lib/values';
import { NotePageModal, OpenSelectOpts } from './note-modal';
import { SelectEditor } from './select-editor';

/**
 * Internal shape of the core toolbar's new-item menu (`QueryController.
 * newItemMenu` — not in the public API). Guarded at runtime before use.
 */
interface CoreNewItemMenu {
	open(name?: string, frontmatterProcessor?: (fm: Record<string, unknown>) => void): Promise<void>;
	close(): void;
}

export class NotionListView extends BasesView {
	readonly type = NOTION_LIST_VIEW;
	private rootEl: HTMLElement;
	/** The controller this view was created for (holds the core toolbar). */
	private readonly queryCtrl: QueryController;
	/** True while the toolbar's New button is rerouted to the page panel. */
	private newButtonPatched = false;
	/** Pill / list classification, recomputed each update. */
	private pills: PillDetection = { pillProps: new Set(), listProps: new Set() };
	/** User-pinned value → color overrides from the `pinnedColors` view option. */
	private pinnedColors: PinnedColors = new Map();
	/** How a note's title icon renders (the `titleIcon`/`titleIconCustom` view options). */
	private titleIconCfg: TitleIconConfig = { show: true };
	/** Whether to also push pill colors into the Pretty Properties plugin (the `syncPrettyProperties` view option). */
	private syncPP = false;
	/** Set of group full keys that are currently collapsed. */
	private collapsedGroups = new Set<string>();
	/** The open select editor, if any (also drives outside-click detection). */
	private selectEditor: SelectEditor | null = null;

	constructor(controller: QueryController, parentEl: HTMLElement) {
		super(controller);
		this.queryCtrl = controller;
		this.rootEl = parentEl.createDiv({ cls: 'ntn-root ntn-list-view' });
		this.register(() => this.closeSelectMenu());
		// rootEl.doc resolves to the view's own document, so this also works
		// when the view lives in a popout window (plain `document` would not).
		// One persistent capture-phase listener that no-ops unless a menu is open
		// — do not revert to a per-menu `document.addEventListener`.
		this.registerDomEvent(this.rootEl.doc, 'pointerdown', (evt) => {
			if (!this.selectEditor) return;
			const target = evt.target as Node;
			if (this.selectEditor.contains(target)) return;
			// A click on the anchoring cell is left to that cell's own click
			// handler, which toggles the menu shut (see openSelectEditor).
			// Closing here too would let the click re-open it instead.
			if (this.selectEditor.anchorEl.contains(target)) return;
			this.closeSelectMenu();
		}, { capture: true });
		this.patchToolbarNew();
	}


	onDataUpdated(): void {
		// The toolbar may not have existed at construction time; retry until
		// the patch lands (no-op once it has).
		this.patchToolbarNew();
		const root = this.rootEl;
		root.empty();

		// Default-on: only an explicit `false` turns wrapping off (mirrors verticalLines).
		root.toggleClass('ntn-wrap', this.config.get('wrapCells') !== false);
		root.toggleClass('ntn-vlines', this.config.get('verticalLines') !== false);

		const props = this.config.getOrder();
		this.pills = computePillProps(props, this.data.data, this.config, this.app);
		this.pinnedColors = parsePinnedColors(this.config.get('pinnedColors'));
		this.titleIconCfg = readTitleIconConfig(this.config);
		this.syncPP = this.config.get('syncPrettyProperties') === true;

		const listContainer = root.createDiv({ cls: 'ntn-list-container' });

		// ---- Body (group-aware) ----
		let renderedCount = 0;
		let limitRaw = this.config.get('rowCount');
		if (limitRaw === undefined) limitRaw = '10';
		const limitStr = String(limitRaw).trim();
		const limit = (limitStr === 'all' || limitStr === '0') ? 'all' : parseInt(limitStr, 10) || 10;

		const folderGrouped = isGroupedByFolder(this.app, this.data.groupedData);
		const roots = folderGrouped
			? hideSoleTopLevelFolder(buildFolderGroups(this.data.groupedData))
			: buildGroupTree(this.data.groupedData);

		const renderNode = (node: GroupNode, depth: number) => {
			if (limit !== 'all' && renderedCount >= limit) return;

			let isCollapsed = false;
			if (node.key) {
				isCollapsed = this.collapsedGroups.has(node.fullKey);

				const gRow = listContainer.createDiv({ cls: 'ntn-group-row' });
				// Inline style, not a CSS custom prop: some themes' broad
				// div-padding resets have higher specificity than a var()
				// read from a class selector, but nothing beats an inline style.
				// Folder groups get one flat "nested" step (not one per
				// level) — enough to show a subfolder sits under a visible
				// parent group, without stepping further for how deep it
				// actually goes.
				const headerIndent = folderGrouped ? (depth > 0 ? 32 : 12) : (depth * 20) + 12;
				gRow.setCssStyles({ paddingLeft: `${headerIndent}px` });

				// Add toggle icon
				const toggleIcon = gRow.createSpan({ cls: 'ntn-group-toggle' });
				toggleIcon.setText(isCollapsed ? '▶' : '▼');
				toggleIcon.addEventListener('click', () => {
					if (isCollapsed) {
						this.collapsedGroups.delete(node.fullKey);
					} else {
						this.collapsedGroups.add(node.fullKey);
					}
					this.onDataUpdated();
				});

				if (folderGrouped) {
					// A nested subfolder (not the top-level folder) gets a plain
					// folder icon ahead of its label, always on — no view option,
					// just a quick visual cue it's a subfolder, not another
					// top-level group.
					if (depth > 0) {
						const folderIcon = gRow.createSpan({ cls: 'ntn-group-folder-icon' });
						setIcon(folderIcon, 'folder');
					}
					gRow.createSpan({ cls: 'ntn-group-folder-label', text: node.key });
				} else {
					const pill = gRow.createSpan({ cls: 'ntn-pill' });
					this.applyPillColor(pill, node.fullKey);
					pill.setText(node.key);
				}

				gRow.createSpan({ cls: 'ntn-group-count', text: String(countEntries(node)) });
			}

			if (isCollapsed) return;

			// Render entries at this level
			for (const entry of node.entries) {
				if (limit !== 'all' && renderedCount >= limit) break;
				const rowEl = this.renderRow(listContainer, entry, props);
				if (node.key) {
					// Indent entries slightly more than their group header
					const entryIndent = folderGrouped ? (depth > 0 ? 52 : 32) : (depth * 20) + 30;
					rowEl.setCssStyles({ paddingLeft: `${entryIndent}px` });
				}
				renderedCount++;
			}

			// Render children
			for (const child of node.children.values()) {
				renderNode(child, node.key ? depth + 1 : depth);
			}
		};

		for (const rootNode of roots.values()) {
			renderNode(rootNode, 0);
		}

		// ---- "+ New" footer ----
		const footerWrap = root.createDiv({ cls: 'ntn-footer-wrap' });
		
		const newRow = footerWrap.createDiv({ cls: 'ntn-new-row' });
		newRow.createSpan({ cls: 'ntn-new-plus', text: '+' });
		newRow.createSpan({ text: 'New' });
		newRow.addEventListener('click', () => void this.createAndOpenPage());
	}

	/**
	 * Each row stacks vertically — title on its own line, then every other
	 * property on its own line below (icon + value), Notion-list-style —
	 * rather than cramming properties into a horizontal row next to the
	 * title, which left little room for any of them to actually be read.
	 */
	private renderRow(
		container: HTMLElement,
		entry: BasesEntry,
		props: BasesPropertyId[],
	): HTMLElement {
		const rowEl = container.createDiv({ cls: 'ntn-list-row' });
		const titleRow = rowEl.createDiv({ cls: 'ntn-list-title-row' });
		this.renderCell(titleRow, entry, 'file.name');

		const visibleProps = props.filter((prop) => prop !== 'file.name');
		if (visibleProps.length) {
			const propsWrap = rowEl.createDiv({ cls: 'ntn-list-props' });
			for (const prop of visibleProps) {
				const propRow = propsWrap.createDiv({ cls: 'ntn-list-prop-row' });
				const iconSpan = propRow.createSpan({ cls: 'ntn-list-prop-icon' });
				setIcon(iconSpan, getPropertyIcon(this.app, prop));
				const valueWrap = propRow.createDiv({ cls: 'ntn-list-prop-value' });
				this.renderCell(valueWrap, entry, prop);
			}
		}
		return rowEl;
	}

	private renderCell(td: HTMLElement, entry: BasesEntry, prop: BasesPropertyId): void {
		if (prop === 'file.name') {
			td.addClass('ntn-col-title'); // Inherit some styling like min-width
			
			const titleWrap = td.createDiv({ cls: 'ntn-title-wrap' });
			renderTitleIcon(titleWrap, this.titleIconCfg, this.app, entry);

			const link = titleWrap.createSpan({ text: entry.file.basename, cls: 'ntn-title-text' });
			link.addEventListener('click', (evt) => {
				// Ctrl/Cmd always means "new tab", whatever `openMode` says.
				const modified = evt.ctrlKey || evt.metaKey;
				if (!modified && this.config.get('openMode') === 'panel') {
					this.openPagePanel(entry.file);
					return;
				}
				void this.app.workspace.openLinkText(entry.file.path, '', modified);
			});
			return;
		}

		const value = entry.getValue(prop);
		const editable = isEditableProp(prop);
		const propName = propBareName(prop);

		// ---- Pills (lists, tags, user-selected select-like properties) ----
		if (this.pills.pillProps.has(prop)) {
			const disableColorColumns = this.config.get('disableColorColumns') as string[] || [];
			const useDefaultColor = !disableColorColumns.includes(prop);

			const wrap = td.createDiv({ cls: 'ntn-pills' });
			const items = valueToStrings(value);
			for (const item of items) {
				const pill = wrap.createSpan({ cls: 'ntn-pill' });
				this.applyPillColor(pill, item, useDefaultColor);
				pill.setText(pillLabel(item));
				if (this.syncPP) {
					syncPillColorToPrettyProperties(
						this.app, td.doc, propName, pillLabel(item),
						resolvePillColor(item, this.pinnedColors, useDefaultColor),
					);
				}
			}
			if (editable) {
				td.addClass('ntn-editable');
				td.addEventListener('click', () =>
					this.openSelectEditor(td, entry, prop, propName, useDefaultColor),
				);
				// Keep an open menu pointed at this re-rendered cell so
				// click-to-toggle keeps working after a write re-renders the table.
				this.selectEditor?.reanchorIfMatches(td, entry.file.path, prop);
			}
			return;
		}

		// ---- Checkboxes write straight back to frontmatter ----
		// A checkbox property with nothing set yet comes back as a nullish
		// value, not a `BooleanValue(false)` — still render it as an
		// (unchecked) checkbox rather than an empty cell, using the
		// vault-registered property type to recognize it.
		if (value instanceof BooleanValue || (isNullish(value) && getPropertyMetaType(this.app, prop) === 'checkbox')) {
			const cb = td.createEl('input', { type: 'checkbox', cls: 'ntn-checkbox' });
			cb.checked = value instanceof BooleanValue && value.isTruthy();
			if (editable) {
				cb.addEventListener('change', () => {
					void this.writeProperty(entry.file, propName, cb.checked);
				});
			} else {
				cb.disabled = true;
			}
			return;
		}

		// ---- Plain values: native render, click-to-edit for note.* ----
		// The standard `markdown-rendered` class (the same one Obsidian's own
		// reading view carries) so a theme or CSS snippet that scopes its
		// rules to it — highlight color, callouts, anything beyond bare
		// markdown-it output — actually applies here too, not just in an
		// actual Obsidian pane.
		const cellEl = td.createDiv({ cls: 'ntn-cell markdown-rendered' });
		if (!isNullish(value)) {
			// A link/file value always renders through Bases' own native Value
			// renderer, never through MarkdownRenderer — that path strips the
			// value down to a bare display string for a clean truncation
			// (e.g. "Folder/Note" -> "Note"), which also strips away the only
			// thing that made it a real, clickable, navigate-on-click link.
			const isLink = value instanceof LinkValue || value instanceof FileValue;
			const raw = value.toString();
			const metaType = getPropertyMetaType(this.app, prop);
			if (!isLink && raw && (!metaType || metaType === 'text' || metaType === 'multitext')) {
				void MarkdownRenderer.render(this.app, raw, cellEl, entry.file.path, this);
			} else {
				value.renderTo(cellEl, this.app.renderContext);
			}
		}
		if (editable) {
			td.addClass('ntn-editable');
			const kind = value instanceof NumberValue ? 'number' : 'text';
			td.addEventListener('click', (evt) => {
				// Don't hijack clicks on links rendered inside the cell.
				if ((evt.target as HTMLElement).closest('a')) return;
				this.editCell(td, entry, propName, isNullish(value) ? '' : value.toString(), kind);
			});
		}
	}

	/** Swap a cell's content for an input; commit on Enter/blur, cancel on Esc. */
	private editCell(
		td: HTMLElement,
		entry: BasesEntry,
		propName: string,
		current: string,
		kind: 'text' | 'number',
	): void {
		if (td.querySelector('.ntn-input')) return; // already editing
		// Size the editor to the cell as it currently renders, rather than a
		// fixed size — measure before emptying (which would collapse the cell).
		const rect = td.getBoundingClientRect();
		// A cell taller than a single line (wrapped long text) needs a textarea
		// so the text wraps and stays visible; a single-line <input> would just
		// scroll it horizontally. Numbers always use a single-line input.
		const multiline = kind === 'text' && rect.height > 40;
		td.empty();
		const input = multiline
			? td.createEl('textarea', { cls: 'ntn-input ntn-textarea' })
			: td.createEl('input', { type: 'text', cls: 'ntn-input' });
		input.setCssStyles({ width: `${rect.width}px`, height: `${rect.height}px` });
		input.value = current;
		input.focus();
		input.select();

		let committed = false;
		const commit = () => {
			if (committed) return;
			committed = true;
			const raw = input.value.trim();
			// Unchanged value: no write fires, so Bases won't re-render — discard
			// the input ourselves, otherwise the edit box lingers in the cell.
			if (raw === current) {
				this.onDataUpdated();
				return;
			}
			let out: unknown = raw;
			if (kind === 'number') {
				const n = Number(raw);
				out = raw === '' ? null : (Number.isNaN(n) ? raw : n);
			} else if (raw === '') {
				out = null;
			}
			void this.writeProperty(entry.file, propName, out);
		};

		input.addEventListener('keydown', (ev: Event) => {
			const evt = ev as KeyboardEvent;
			if (evt.key === 'Enter' && !evt.shiftKey) {
				// Shift+Enter inserts a newline in the textarea; plain Enter commits.
				evt.preventDefault();
				commit();
			} else if (evt.key === 'Escape') {
				committed = true; // suppress blur commit
				this.onDataUpdated(); // re-render, discarding the edit
			}
		});
		input.addEventListener('blur', commit);
	}

	private async writeProperty(file: TFile, propName: string, value: unknown): Promise<void> {
		try {
			await this.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
				if (value === null) {
					delete fm[propName];
				} else {
					fm[propName] = value;
				}
			});
			// Bases reacts to the metadata change and calls onDataUpdated for us.
		} catch (e) {
			console.error(`${LOG_PREFIX} failed to write property`, propName, e);
			new Notice(`Couldn't update "${propName}".`);
			this.onDataUpdated();
		}
	}

	/**
	 * Reroute the core toolbar's New button to the page panel while this
	 * view is active. The button lives on the query controller, outside this
	 * view's DOM, so its menu's `open` is shadowed on the instance and
	 * restored on unload. `newItemMenu` is internal API — if it ever moves,
	 * the guard below simply leaves the core behavior untouched (and the
	 * footer "+ New" falls back to its own capture flow).
	 */
	private patchToolbarNew(): void {
		if (this.newButtonPatched) return;
		const menu = (this.queryCtrl as unknown as { newItemMenu?: CoreNewItemMenu })
			.newItemMenu;
		if (!menu || typeof menu.open !== 'function' || typeof menu.close !== 'function') {
			return;
		}

		const orig = menu.open.bind(menu);
		const patched = async (
			name?: string,
			fmProc?: (fm: Record<string, unknown>) => void,
		): Promise<void> => {
			// Phones already get a full-screen tab from the core flow.
			if (Platform.isPhone) return orig(name, fmProc);
			let created: TFile | undefined;
			const ref = this.app.vault.on('create', (file) => {
				if (file instanceof TFile) created = file;
			});
			// Keep the core popover invisible for the instant it exists.
			const body = this.rootEl.doc.body;
			body.addClass('ntn-hide-new-popover');
			try {
				// The core flow still creates the file (folder + filter
				// frontmatter) and opens its popover, hidden by the class above.
				await orig(name, fmProc);
			} finally {
				this.app.vault.offref(ref);
				menu.close(); // tear down the hidden popover
				body.removeClass('ntn-hide-new-popover');
			}
			if (created) this.openPagePanel(created);
		};

		menu.open = patched;
		this.newButtonPatched = true;
		this.register(() => {
			// The bound original behaves identically for any later caller.
			menu.open = orig;
			this.newButtonPatched = false;
		});
	}

	/**
	 * "+ New" flow: create the note through the core Bases flow — so it lands
	 * in the configured folder and gets the frontmatter implied by the view's
	 * filters — then edit it in the centered Notion-style page panel instead
	 * of the small popover Obsidian anchors to the toolbar's New button.
	 */
	private async createAndOpenPage(): Promise<void> {
		// On phones the core flow already opens the note in a full-screen
		// tab; with the toolbar patch in place, createFileForView routes
		// through the patched menu, which opens the panel for us.
		if (Platform.isPhone || this.newButtonPatched) {
			await this.createFileForView();
			return;
		}
		// createFileForView resolves with void, so capture the file it
		// creates through the vault's create event.
		let created: TFile | undefined;
		const ref = this.app.vault.on('create', (file) => {
			if (file instanceof TFile) created = file;
		});
		try {
			await this.createFileForView();
		} finally {
			this.app.vault.offref(ref);
		}
		if (!created) return;

		// Dismiss the toolbar-anchored popover the core flow opened; the core
		// new-item menu closes itself on any click outside the popover.
		const doc = this.rootEl.doc;
		if (doc.querySelector('.bases-new-item-popover')) doc.body.click();

		this.openPagePanel(created);
	}

	/** Open a note centered in the Notion-style page panel. */
	private openPagePanel(file: TFile): void {
		new NotePageModal(this.app, file, {
			applyColor: (pill, text) => this.applyPillColor(pill, text),
			write: (f, propName, value) => this.writeProperty(f, propName, value),
			isPillProp: (name) =>
				this.pills.pillProps.has(`note.${name}` as BasesPropertyId),
			isListProp: (name) =>
				this.pills.listProps.has(`note.${name}` as BasesPropertyId),
			openSelect: (opts) => this.openSelectAt(opts),
			reanchorSelect: (anchor, filePath, propName) =>
				void this.selectEditor?.reanchorIfMatches(
					anchor, filePath, `note.${propName}` as BasesPropertyId,
				),
			closeSelect: () => this.closeSelectMenu(),
		}).open();
	}

	/** Color a pill element using this view's pinned-color overrides. */
	private applyPillColor(pill: HTMLElement, text: string, useDefaultColor = true): void {
		applyPillColor(pill, text, this.pinnedColors, useDefaultColor);
	}

	/** Open the Notion-style select editor for a pill cell of the table. */
	private openSelectEditor(
		td: HTMLElement,
		entry: BasesEntry,
		prop: BasesPropertyId,
		propName: string,
		useDefaultColor = true,
	): void {
		this.openSelectAt({
			anchor: td,
			file: entry.file,
			propName,
			current: valueToStrings(entry.getValue(prop)),
			isList: this.pills.listProps.has(prop),
			useDefaultColor,
		});
	}

	/**
	 * Open the select editor anchored anywhere — a table cell or a property
	 * row of the page panel. Known values always come from the live query
	 * result; lifetime stays with the view (outside-click / Esc / unload).
	 */
	private openSelectAt(opts: OpenSelectOpts): void {
		// Clicking the element whose menu is already open toggles it shut.
		if (this.selectEditor?.anchorEl === opts.anchor) {
			this.closeSelectMenu();
			return;
		}
		this.closeSelectMenu();
		const prop = `note.${opts.propName}` as BasesPropertyId;
		this.selectEditor = new SelectEditor({
			doc: this.rootEl.doc,
			win: this.rootEl.win,
			anchor: opts.anchor,
			entries: this.data.data,
			file: opts.file,
			current: opts.current,
			prop,
			isList: opts.isList,
			applyColor: (pill, text) => this.applyPillColor(pill, text, opts.useDefaultColor ?? true),
			write: (value) =>
				void this.writeProperty(opts.file, opts.propName, value)
					.then(() => opts.onWrite?.()),
			setColor: (value, colorName) => this.setPinnedColor(value, colorName),
			getOpacity: (value) => resolvePillOpacity(value, this.pinnedColors),
			setOpacity: (value, opacity) => this.setPinnedOpacity(value, opacity),
			renameOption: (oldValue, newValue) => this.renameOption(prop, opts.propName, oldValue, newValue),
			getOrder: () => this.getSelectOptionOrder(opts.propName),
			setOrder: (order) => this.setSelectOptionOrder(opts.propName, order),
			onClose: () => { this.selectEditor = null; },
		});
	}

	/** Saved option order for a select/pill property (lowercased value keys). */
	private getSelectOptionOrder(propName: string): string[] {
		const map = this.config.get('selectOrders') as Record<string, string[]> | undefined;
		const order = map?.[propName];
		return Array.isArray(order) ? order.map((s) => String(s).toLowerCase()) : [];
	}

	/** Persist a select/pill property's option order, keyed by its bare name. */
	private setSelectOptionOrder(propName: string, order: string[]): void {
		const current = this.config.get('selectOrders') as Record<string, string[]> || {};
		this.config.set('selectOrders', { ...current, [propName]: order });
	}

	/**
	 * Pin a value to a specific Notion color. Updates the live map for instant
	 * feedback in the open editor, then persists into the `pinnedColors` view
	 * option so it survives reloads and is editable from the view settings
	 * too. Keeps whatever opacity the value already had pinned.
	 */
	private setPinnedColor(value: string, colorName: string): void {
		const key = value.replace(/^#/, '').toLowerCase();

		if (colorName === 'default') {
			this.pinnedColors.delete(key);
		} else {
			const color = colorByName(colorName);
			if (!color) return;
			const opacity = this.pinnedColors.get(key)?.opacity ?? 100;
			this.pinnedColors.set(key, { color, opacity });
		}

		this.persistPinnedColors();
	}

	/**
	 * Set a value's pinned color's opacity. If the value isn't explicitly
	 * pinned yet (still on its deterministic hash color), pins that color
	 * first — opacity is a property of a pinned color, not of the value by
	 * itself.
	 */
	private setPinnedOpacity(value: string, opacity: number): void {
		const key = value.replace(/^#/, '').toLowerCase();
		const color = this.pinnedColors.get(key)?.color ?? resolvePillColor(value, this.pinnedColors);
		this.pinnedColors.set(key, { color, opacity: Math.max(0, Math.min(100, opacity)) });
		this.persistPinnedColors();
	}

	/** Rewrite the `pinnedColors` view option from the live map. */
	private persistPinnedColors(): void {
		const list: string[] = [];
		for (const [key, entry] of this.pinnedColors) {
			list.push(entry.opacity === 100
				? `${key}=${entry.color.name}`
				: `${key}=${entry.color.name}:${entry.opacity}`);
		}
		this.config.set('pinnedColors', list);
	}

	/**
	 * Rename a value everywhere it's used: rewrites every note's
	 * frontmatter that holds it, and carries over any pinned color/opacity
	 * to the new key so the rename doesn't silently lose it.
	 */
	private renameOption(prop: BasesPropertyId, propName: string, oldValue: string, newValue: string): void {
		const oldKey = oldValue.replace(/^#/, '').toLowerCase();
		const newKey = newValue.replace(/^#/, '').toLowerCase();
		const pinned = this.pinnedColors.get(oldKey);
		if (pinned) {
			this.pinnedColors.delete(oldKey);
			this.pinnedColors.set(newKey, pinned);
			this.persistPinnedColors();
		}
		void renamePillValue(this.app, this.data.data, prop, propName, oldValue, newValue);
	}

	private closeSelectMenu(): void {
		this.selectEditor?.close();
		this.selectEditor = null;
	}
}
