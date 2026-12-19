import {
    App,
    Notice,
    Plugin,
    PluginSettingTab,
    SettingDefinition,
    SettingDefinitionItem,
    TFile,
    TFolder,
    normalizePath,
} from "obsidian";

type StringListSettingKey = "excludedFolders" | "excludedFiles" | "scanFolders";

interface TaskCheckerSettings {
    excludedFolders: string[];
    excludedFiles: string[];
    scanFolders: string[];
}

const DEFAULT_SETTINGS: TaskCheckerSettings = {
    excludedFolders: [],
    excludedFiles: [],
    scanFolders: [],
};

const LIST_SETTING_KEYS: readonly StringListSettingKey[] = [
    "excludedFolders",
    "excludedFiles",
    "scanFolders",
];

function createDefaultSettings(): TaskCheckerSettings {
    return {
        excludedFolders: [...DEFAULT_SETTINGS.excludedFolders],
        excludedFiles: [...DEFAULT_SETTINGS.excludedFiles],
        scanFolders: [...DEFAULT_SETTINGS.scanFolders],
    };
}

function isStringListSettingKey(value: string): value is StringListSettingKey {
    return (LIST_SETTING_KEYS as readonly string[]).includes(value);
}

function parseListControlKey(key: string): { list: StringListSettingKey; index: number } | null {
    const [listKey, indexText, ...rest] = key.split(".");
    if (rest.length > 0 || !listKey || !indexText || !isStringListSettingKey(listKey) || !/^\d+$/.test(indexText)) {
        return null;
    }
    return { list: listKey, index: Number(indexText) };
}

const UNCHECKED_TASK_PATTERN = /^\s*- \[ \]/m;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
    return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/**
 * Pulls a string array out of JSON text that failed to parse, e.g. when a
 * comma is missing between entries. Returns null when the key is absent.
 */
function extractStringArrayLoose(raw: string, key: string): string[] | null {
    const match = new RegExp(`"${key}"\\s*:\\s*\\[`).exec(raw);
    if (!match) {
        return null;
    }
    const start = match.index + match[0].length;
    const end = raw.indexOf("]", start);
    if (end === -1) {
        return null;
    }
    const body = raw.slice(start, end);
    const values: string[] = [];
    const stringLiteral = /"((?:[^"\\]|\\.)*)"/g;
    let item: RegExpExecArray | null;
    while ((item = stringLiteral.exec(body)) !== null) {
        try {
            values.push(JSON.parse(`"${item[1]}"`) as string);
        } catch {
            values.push(item[1]);
        }
    }
    return values;
}

/**
 * Turns a stored path into a vault-relative path using direct path lookups.
 * Older settings used absolute filesystem paths; those are mapped onto a
 * vault file or folder when a matching path suffix exists in the vault.
 */
function toVaultRelativePath(stored: string, pathExists: (path: string) => boolean): string {
    const normalized = normalizePath(stored.replace(/\\/g, "/")).replace(/\/$/, "");
    if (!normalized) {
        return "";
    }
    if (pathExists(normalized)) {
        return normalized;
    }

    const parts = normalized.split("/").filter((part) => part.length > 0);
    for (let i = 0; i < parts.length; i++) {
        const candidate = parts.slice(i).join("/");
        if (pathExists(candidate)) {
            return candidate;
        }
    }

    return normalized;
}

function parseSettings(data: unknown, pathExists: (path: string) => boolean): TaskCheckerSettings {
    const record = isRecord(data) ? data : {};
    const folders = isStringArray(record.excludedFolders) ? record.excludedFolders : [];
    const files = isStringArray(record.excludedFiles) ? record.excludedFiles : [];
    const scanFolders = isStringArray(record.scanFolders) ? record.scanFolders : [];

    return {
        excludedFolders: folders
            .map((folder) => toVaultRelativePath(folder, pathExists))
            .filter((folder) => folder.length > 0),
        excludedFiles: files
            .map((file) => toVaultRelativePath(file, pathExists))
            .filter((file) => file.length > 0),
        scanFolders: scanFolders
            .map((folder) => toVaultRelativePath(folder, pathExists))
            .filter((folder) => folder.length > 0),
    };
}

function fileToWikiLink(file: TFile): string {
    const linkPath = file.path.replace(/\.md$/i, "");
    return `[[${linkPath}]]`;
}

function isExcludedFolder(filePath: string, excludedFolders: string[]): boolean {
    return excludedFolders.some((folder) => {
        if (!folder) {
            return false;
        }
        return filePath === folder || filePath.startsWith(`${folder}/`);
    });
}

/**
 * Scans notes in the configured scan scope (or the whole vault minus
 * exclusions) for incomplete tasks (`- [ ]` at the start of a line, with only
 * whitespace before it) and can write a dated list of wikilinks, or report how
 * many such notes exist. Excluded folders are never traversed or read.
 */
export default class TaskChecker extends Plugin {
    settings: TaskCheckerSettings = createDefaultSettings();
    /** Set when data.json exists but cannot be read; blocks overwriting it. */
    private settingsFileUnreadable = false;
    private saveBlockedNoticeShown = false;

    async loadSettings() {
        const pathExists = (path: string) => this.app.vault.getAbstractFileByPath(path) !== null;

        let loadedData: unknown = null;
        try {
            loadedData = await this.loadData();
        } catch (error: unknown) {
            console.error("Task Checker: data.json is not valid JSON", error);
        }

        if (loadedData != null) {
            this.settings = parseSettings(loadedData, pathExists);
            return;
        }

        const raw = await this.readSettingsFile();
        if (raw == null || raw.trim() === "") {
            this.settings = createDefaultSettings();
            return;
        }

        const folders = extractStringArrayLoose(raw, "excludedFolders") ?? [];
        const files = extractStringArrayLoose(raw, "excludedFiles") ?? [];
        const scanFolders = extractStringArrayLoose(raw, "scanFolders") ?? [];
        if (folders.length === 0 && files.length === 0 && scanFolders.length === 0) {
            this.settings = createDefaultSettings();
            this.settingsFileUnreadable = true;
            new Notice("Task Checker: data.json is corrupt. Fix the file, then reload the plugin.");
            return;
        }

        this.settings = parseSettings({ excludedFolders: folders, excludedFiles: files, scanFolders }, pathExists);
        await this.saveSettings();
        new Notice("Task Checker repaired your settings file (data.json).");
    }

    async saveSettings() {
        if (this.settingsFileUnreadable) {
            if (!this.saveBlockedNoticeShown) {
                this.saveBlockedNoticeShown = true;
                new Notice("Task Checker: not saving because data.json is corrupt. Fix the file, then reload the plugin.");
            }
            return;
        }
        await this.saveData(this.settings);
    }

    private async readSettingsFile(): Promise<string | null> {
        try {
            return await this.app.vault.adapter.read(normalizePath(`${this.manifest.dir}/data.json`));
        } catch {
            return null;
        }
    }

    async onload() {
        try {
            await this.loadSettings();
        } catch (error: unknown) {
            console.error("Task Checker: Error loading settings, using defaults", error);
            this.settings = createDefaultSettings();
        }

        this.addSettingTab(new TaskCheckerSettingTab(this.app, this));

        this.addRibbonIcon("check-circle", "List files with tasks", () => {
            this.run(() => this.listFilesWithTasks(), "Could not write the list of files with tasks.");
        });

        this.addCommand({
            id: "list-files-with-tasks",
            name: "List files with tasks",
            callback: () => {
                this.run(() => this.listFilesWithTasks(), "Could not write the list of files with tasks.");
            },
        });

        this.addCommand({
            id: "show-task-count",
            name: "Show task count",
            callback: () => {
                this.run(() => this.showTaskCount(), "Could not count files with tasks.");
            },
        });
    }

    /** Runs an async command from a void-returning callback, reporting failures. */
    private run(task: () => Promise<void>, failureMessage: string): void {
        task().catch((error: unknown) => {
            console.error(`Task Checker: ${failureMessage}`, error);
            new Notice(failureMessage);
        });
    }

    async listFilesWithTasks() {
        const filesWithTasks = await this.findFilesWithTasks();

        if (filesWithTasks.length === 0) {
            new Notice("No files with tasks found.");
            return;
        }

        const fileList = filesWithTasks.map(fileToWikiLink).join("\n");
        const localDate = new Date().toLocaleDateString("en-CA");
        const fileName = `todo-files-${localDate}.md`;
        const existing = this.app.vault.getAbstractFileByPath(fileName);

        if (existing instanceof TFile) {
            await this.app.vault.modify(existing, fileList);
        } else {
            await this.app.vault.create(fileName, fileList);
        }

        new Notice(`Files with tasks have been written to ${fileName}`);
    }

    async showTaskCount() {
        const filesWithTasks = await this.findFilesWithTasks();
        new Notice(`Total number of files with tasks: ${filesWithTasks.length}`);
    }

    private getScanRootFolders(): TFolder[] {
        if (this.settings.scanFolders.length === 0) {
            return [this.app.vault.getRoot()];
        }

        const roots: TFolder[] = [];
        for (const storedPath of this.settings.scanFolders) {
            const folderPath = storedPath.replace(/\/+$/, "");
            const folder = folderPath
                ? this.app.vault.getFolderByPath(folderPath)
                : this.app.vault.getRoot();
            if (folder && !isExcludedFolder(folder.path, this.settings.excludedFolders)) {
                roots.push(folder);
            }
        }
        return roots;
    }

    async findFilesWithTasks(): Promise<TFile[]> {
        const excludedFiles = new Set(this.settings.excludedFiles);
        const foldersToWalk = this.getScanRootFolders();
        const candidates = new Map<string, TFile>();

        while (foldersToWalk.length > 0) {
            const folder = foldersToWalk.pop();
            if (!folder) {
                break;
            }
            for (const child of folder.children) {
                if (child instanceof TFolder) {
                    if (!isExcludedFolder(child.path, this.settings.excludedFolders)) {
                        foldersToWalk.push(child);
                    }
                } else if (child instanceof TFile && child.extension === "md" && !excludedFiles.has(child.path)) {
                    candidates.set(child.path, child);
                }
            }
        }

        const filesWithTasks: TFile[] = [];
        for (const file of candidates.values()) {
            try {
                const content = await this.app.vault.cachedRead(file);
                if (UNCHECKED_TASK_PATTERN.test(content)) {
                    filesWithTasks.push(file);
                }
            } catch (error: unknown) {
                console.error(`Task Checker: Unable to read ${file.path}`, error);
            }
        }

        return filesWithTasks;
    }
}

class TaskCheckerSettingTab extends PluginSettingTab {
    plugin: TaskChecker;

    constructor(app: App, plugin: TaskChecker) {
        super(app, plugin);
        this.plugin = plugin;
    }

    getControlValue(key: string): unknown {
        const target = parseListControlKey(key);
        if (!target) {
            return super.getControlValue(key);
        }
        return this.plugin.settings[target.list][target.index];
    }

    async setControlValue(key: string, value: unknown): Promise<void> {
        const target = parseListControlKey(key);
        if (!target) {
            await super.setControlValue(key, value);
            return;
        }
        const entries = this.plugin.settings[target.list];
        if (target.index >= entries.length) {
            return;
        }
        const nextValue = typeof value === "string" ? value.trim() : "";
        if (nextValue.length === 0) {
            entries.splice(target.index, 1);
        } else {
            entries[target.index] = nextValue;
        }
        await this.plugin.saveSettings();
    }

    getSettingDefinitions(): SettingDefinitionItem[] {
        return [
            this.buildPathListDefinition(
                "excludedFolders",
                "Excluded folders",
                "No folders excluded.",
                "Add folder",
                "Folder",
                "folder",
            ),
            this.buildPathListDefinition(
                "excludedFiles",
                "Excluded files",
                "No files excluded.",
                "Add file",
                "File",
                "file",
            ),
            this.buildPathListDefinition(
                "scanFolders",
                "Folders to scan",
                "All folders are scanned except excluded folders.",
                "Add scan folder",
                "Folder",
                "folder",
            ),
        ];
    }

    private buildPathListDefinition(
        list: StringListSettingKey,
        heading: string,
        emptyState: string,
        addLabel: string,
        itemLabel: string,
        controlType: "folder" | "file",
    ): SettingDefinitionItem {
        const entries = this.plugin.settings[list];
        return {
            type: "list" as const,
            heading,
            emptyState,
            addItem: {
                name: addLabel,
                action: () => {
                    entries.push("");
                    this.update();
                },
            },
            onDelete: (idx: number) => {
                entries.splice(idx, 1);
                this.persist();
            },
            items: entries.map((entry, index): SettingDefinition => {
                const base = {
                    name: entry || `${itemLabel} ${index + 1}`,
                    searchable: false,
                };
                if (controlType === "folder") {
                    return {
                        ...base,
                        control: {
                            type: "folder",
                            key: `${list}.${index}`,
                            defaultValue: "",
                            placeholder: "Select a folder",
                        },
                    };
                }
                return {
                    ...base,
                    control: {
                        type: "file",
                        key: `${list}.${index}`,
                        defaultValue: "",
                        placeholder: "Select a file",
                        filter: (file: TFile) => file.extension === "md",
                    },
                };
            }),
        };
    }

    /**
     * Saves from a void-returning list callback. Obsidian does not await these,
     * so the rejection has to be handled here.
     */
    private persist(): void {
        this.plugin
            .saveSettings()
            .then(() => {
                this.update();
            })
            .catch((error: unknown) => {
                console.error("Task Checker: Error saving settings", error);
                new Notice("Could not save settings.");
            });
    }
}
