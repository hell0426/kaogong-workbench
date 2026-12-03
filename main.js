/*
 * 考公工作台 — 贴图 + 写心得，一键让 DeepSeek Harness 干活
 *
 * 设计原则：
 * - 插件只做三件事：收图、收字、调 dsh headless
 * - 所有智能都在 DSH 引擎和库里的 CLAUDE.md 里
 * - 不实现 AI 协议，只用命令行（已验证：headless --json 输出结构化事件流）
 */

const obsidian = require("obsidian");
const { Plugin, PluginSettingTab, Setting, ItemView, Notice, MarkdownRenderer, TFile, normalizePath } = obsidian;
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const VIEW_TYPE = "kaogong-workbench-view";

const DEFAULT_SETTINGS = {
    dshPath: "D:\\DeepSeek_Harness\\resources\\runtime\\cli\\bin\\dsh.cmd",
    model: "deepseek:deepseek-official/deepseek-flash",
    imageFolder: "20_Notes（知识库）/考公/考公分数照片",
    dataNote: "20_Notes（知识库）/考公/考公数据.md",
    sessionMode: "daily",   // daily | always-new | forever
    autoOpenData: true,
    renameImages: true,
    writeDiary: false,
    stitchImages: true,     // 同一套卷多张图拼成一张
    ffmpegPath: "",         // 留空 = 自动探测
};

/* ============ 工具函数 ============ */

function todayStr() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 从 ~/.dsh/.credentials.yaml 读 API key（不落盘到插件配置） */
function readApiKey() {
    const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
    const candidates = [
        path.join(home, ".dsh", ".credentials.yaml"),
        path.join(process.env.DSH_HOME || path.join(home, ".dsh"), ".credentials.yaml"),
    ];
    for (const f of candidates) {
        try {
            const txt = fs.readFileSync(f, "utf8");
            const m = /^\s*DEEPSEEK_API_KEY:\s*(\S+)/m.exec(txt);
            if (m && m[1]) return m[1].trim();
        } catch (e) { /* 继续尝试下一个 */ }
    }
    return null;
}

/**
 * 校验 dsh 路径安全性。
 * shell 模式下路径会被 Windows 命令行解释，含 & | < > ^ " 等字符可能导致命令注入。
 * 只允许常规路径字符。
 */
function isSafeDshPath(p) {
    if (typeof p !== "string" || !p.trim()) return false;
    if (p.length > 512) return false;
    // 禁止 shell 元字符
    if (/[&|<>^"`%!;]/.test(p)) return false;
    // 禁止换行
    if (/[\r\n]/.test(p)) return false;
    return true;
}

/**
 * 自动探测本机 dsh 的位置。
 * 依次尝试：已配置路径 → PATH → 常见安装目录 → ~/.dsh/bin
 * 返回第一个存在的绝对路径，找不到返回 null。
 */
function detectDshPath(configured) {
    const HOME = process.env.USERPROFILE || process.env.HOME || os.homedir();
    const exeName = process.platform === "win32" ? "dsh.cmd" : "dsh";
    const candidates = [];

    if (configured && fs.existsSync(configured)) candidates.push(configured);

    // 1) PATH 里找
    const PATH = process.env.PATH || "";
    for (const dir of PATH.split(path.delimiter)) {
        if (!dir) continue;
        candidates.push(path.join(dir, exeName));
        candidates.push(path.join(dir, "dsh"));
    }

    // 2) Windows 常见安装位置：<root>\resources\runtime\cli\bin\dsh.cmd
    if (process.platform === "win32") {
        const roots = [
            "D:\\DeepSeek_Harness",
            "C:\\DeepSeek_Harness",
            "E:\\DeepSeek_Harness",
            path.join(process.env.LOCALAPPDATA || "", "Programs", "DeepSeek Harness"),
            path.join(process.env.LOCALAPPDATA || "", "DeepSeek Harness"),
            "C:\\Program Files\\DeepSeek Harness",
            "C:\\Program Files (x86)\\DeepSeek Harness",
            path.join(HOME, "deepseek-harness"),
            path.join(HOME, "AppData", "Local", "Programs", "DeepSeek Harness"),
        ];
        for (const r of roots) {
            if (!r) continue;
            candidates.push(path.join(r, "resources", "runtime", "cli", "bin", "dsh.cmd"));
            candidates.push(path.join(r, "runtime", "cli", "bin", "dsh.cmd"));
        }
    }

    // 3) 用户目录
    candidates.push(path.join(HOME, ".dsh", "bin", exeName));
    candidates.push(path.join(HOME, "dsh", exeName));

    for (const c of candidates) {
        try {
            if (c && fs.existsSync(c) && fs.statSync(c).isFile() && isSafeDshPath(c)) return c;
        } catch (e) { /* 忽略不可访问的候选 */ }
    }
    return null;
}

/* ============ 主插件 ============ */

/**
 * 自动探测 ffmpeg。找不到返回 null（拼接功能会自动跳过）。
 * 只看存在的文件，不执行它——执行留给调用方。
 */
function detectFfmpeg(configured) {
    const HOME = process.env.USERPROFILE || process.env.HOME || os.homedir();
    const exe = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
    const cands = [];
    if (configured && fs.existsSync(configured)) cands.push(configured);

    for (const dir of (process.env.PATH || "").split(path.delimiter)) {
        if (!dir) continue;
        cands.push(path.join(dir, exe));
    }
    // Windows 常见位置
    cands.push(
        "D:\\ffmpeg\\bin\\ffmpeg.exe",
        "C:\\ffmpeg\\bin\\ffmpeg.exe",
        "E:\\ffmpeg\\bin\\ffmpeg.exe",
        path.join(HOME, "ffmpeg", "bin", exe),
        path.join(process.env.LOCALAPPDATA || "", "Microsoft", "WinGet", "Links", exe),
        path.join(process.env.ProgramFiles || "", "ffmpeg", "bin", exe)
    );
    for (const c of cands) {
        try {
            if (c && fs.existsSync(c) && fs.statSync(c).isFile()) return c;
        } catch (e) { /* 忽略 */ }
    }
    return null;
}

class KaogongWorkbench extends Plugin {
    async onload() {
        await this.loadSettings();

        this.registerView(VIEW_TYPE, (leaf) => new WorkbenchView(leaf, this));

        this.addRibbonIcon("target", "打开考公工作台", () => this.activateView());

        this.addCommand({
            id: "open-workbench",
            name: "打开考公工作台",
            callback: () => this.activateView(),
        });

        this.addSettingTab(new WorkbenchSettingTab(this.app, this));
    }

    // Deliberately no onunload: Obsidian re-initializes open leaves on plugin
    // update, so detaching them here would lose the user's leaf placement.
    // Everything registered in onload() is cleaned up automatically.

    async activateView() {
        const existing = this.app.workspace.getLeavesOfType(VIEW_TYPE);
        if (existing.length) {
            this.app.workspace.revealLeaf(existing[0]);
            return;
        }
        const leaf = this.app.workspace.getLeaf("tab");
        await leaf.setViewState({ type: VIEW_TYPE, active: true });
        this.app.workspace.revealLeaf(leaf);
    }

    async loadSettings() {
        this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());

        // 首次使用（或换了机器）时自动探测 dsh，避免默认路径不适用
        const configured = this.settings.dshPath;
        const configuredOk = configured && fs.existsSync(configured) && isSafeDshPath(configured);
        if (!configuredOk) {
            const found = detectDshPath(configured);
            if (found) {
                this.settings.dshPath = found;
                await this.saveData(this.settings);
            } else {
                // 没找到就清空，让界面提示用户手动填
                this.settings.dshPath = "";
            }
        }
        this.settings._dshAutoDetected = !configuredOk && !!this.settings.dshPath;
    }

    async saveSettings() {
        await this.saveData(this.settings);
    }
}

/* ============ 面板视图 ============ */

class WorkbenchView extends ItemView {
    constructor(leaf, plugin) {
        super(leaf);
        this.plugin = plugin;
        this.images = [];        // [{name, dataUrl, mediaType, filePath}]
        this.running = false;
        this.sessionId = null;
        this.sessionDate = null;
    }

    getViewType() { return VIEW_TYPE; }
    getDisplayText() { return "考公工作台"; }
    getIcon() { return "target"; }

    async onOpen() {
        const root = this.contentEl;
        root.empty();
        root.addClass("kg-root");

        const wrap = root.createDiv({ cls: "kg-wrap" });

        /* ---------- 左栏 ---------- */
        const left = wrap.createDiv({ cls: "kg-left" });

        left.createDiv({ text: "今日记录", cls: "kg-h2" });

        // 贴图区
        const drop = left.createDiv({ cls: "kg-drop" });
        drop.createDiv({ cls: "kg-drop-title", text: "把截图拖到这里" });
        drop.createDiv({ cls: "kg-drop-sub", text: "也可以点击选择，或在面板里 Ctrl+V" });
        this.dropEl = drop;

        const thumbs = left.createDiv({ cls: "kg-thumbs" });
        this.thumbsEl = thumbs;

        // 心得
        left.createEl("div", { text: "今日心得（可选）", cls: "kg-label" });
        this.thoughtEl = left.createEl("textarea", {
            cls: "kg-thought",
            attr: { placeholder: "今天哪几个模块崩了、为什么、下次怎么改……" },
        });

        // 按钮
        const bar = left.createDiv({ cls: "kg-bar" });
        this.runBtn = bar.createEl("button", { text: "开始处理", cls: "mod-cta kg-run" });
        this.clearBtn = bar.createEl("button", { text: "清空" });
        this.modelHint = bar.createDiv({ cls: "kg-modelhint" });

        // 进度
        this.progressEl = left.createDiv({ cls: "kg-progress" });

        /* ---------- 右栏 ---------- */
        const right = wrap.createDiv({ cls: "kg-right" });
        const rHead = right.createDiv({ cls: "kg-rhead" });
        rHead.createDiv({ text: "数据视图", cls: "kg-h2" });
        this.refreshBtn = rHead.createEl("button", { text: "刷新" });
        this.dataEl = right.createDiv({ cls: "kg-data markdown-rendered" });

        this.bindEvents();
        this.renderThumbs();
        this.updateModelHint();
        await this.renderDataNote();
        this.checkEnvironment();
    }

    /** 打开面板时检查依赖，直接告诉用户缺什么、怎么补 */
    checkEnvironment() {
        const s = this.plugin.settings;
        const dshOk = s.dshPath && fs.existsSync(s.dshPath);
        const keyOk = !!readApiKey();

        if (dshOk && keyOk) {
            this.setProgress("ok", "✓ 环境就绪");
            return;
        }

        this.progressEl.empty();
        const line = (kind, text) => {
            const d = this.progressEl.createDiv({ cls: `kg-pline kg-p-${kind}` });
            d.setText(text);
            return d;
        };

        line("info", "环境检查");
        line(dshOk ? "ok" : "err",
            `${dshOk ? "✓" : "✗"} dsh ${dshOk ? s.dshPath : "未找到"}`);
        line(keyOk ? "ok" : "err",
            `${keyOk ? "✓" : "✗"} API Key ${keyOk ? "已读取" : "未找到（~/.dsh/.credentials.yaml）"}`);

        if (!dshOk) {
            line("warn", "→ 到 设置 → 考公工作台 → dsh 路径 里填完整路径");
            line("warn", "   通常形如 …\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd");
        }
        if (!keyOk) {
            line("warn", "→ 先打开 DeepSeek Harness 桌面版登录一次，key 会自动存好");
        }
        this.appendProgress("info", "配好后点「开始处理」即可。");
    }

    async onClose() {
        this.contentEl.empty();
    }

    /* ---------- 事件绑定 ---------- */

    bindEvents() {
        const drop = this.dropEl;

        drop.addEventListener("click", () => {
            const input = document.createElement("input");
            input.type = "file";
            input.accept = "image/*";
            input.multiple = true;
            input.onchange = () => this.addFiles(input.files);
            input.click();
        });

        // Obsidian 在 document 层有全局 drop 监听（会吞掉文件拖放）。
        // 必须在拖放区上阻止默认行为 + 阻止冒泡，并用捕获阶段抢在全局之前。
        const stop = (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (e.stopImmediatePropagation) e.stopImmediatePropagation();
        };

        ["dragenter", "dragover"].forEach((ev) => {
            drop.addEventListener(ev, (e) => {
                stop(e);
                drop.addClass("kg-hot");
            }, true);
        });

        ["dragleave"].forEach((ev) => {
            drop.addEventListener(ev, (e) => {
                stop(e);
                // 只有真正离开区域才取消高亮
                const r = drop.getBoundingClientRect();
                if (e.clientX <= r.left || e.clientX >= r.right ||
                    e.clientY <= r.top || e.clientY >= r.bottom) {
                    drop.removeClass("kg-hot");
                }
            }, true);
        });

        drop.addEventListener("drop", (e) => {
            stop(e);
            drop.removeClass("kg-hot");
            const dt = e.dataTransfer;
            if (!dt) return;

            // ① 外部文件（从微信/资源管理器拖进来）：有真实 File 对象
            let files = dt.files;
            if (!files || !files.length) {
                files = [];
                if (dt.items) {
                    for (const it of dt.items) {
                        if (it.kind === "file") {
                            const f = it.getAsFile();
                            if (f) files.push(f);
                        }
                    }
                }
            }
            if (files && files.length) {
                this.addFiles(files);
                return;
            }

            // ② Obsidian 内部拖拽（从文件浏览器拖笔记/图片）：
            //    只有 "obsidian/files" 这一个 JSON 类型，没有 File 对象
            const obPaths = this.readObsidianDrag(dt);
            if (obPaths && obPaths.length) {
                this.addFromVaultPaths(obPaths);
                return;
            }

            this.setProgress("warn", "⚠ 没有检测到图片文件，请确认拖的是图片");
        }, true);

        // 整个面板也拦一下，避免拖到空白处被 Obsidian 收走
        this.contentEl.addEventListener("dragover", (e) => {
            if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes("Files")) {
                e.preventDefault();
                e.stopPropagation();
            }
        }, true);

        // 面板内任意位置粘贴都接收
        this.contentEl.addEventListener("paste", (e) => {
            const cd = e.clipboardData;
            if (!cd) return;

            // ① 真实图片（截图软件/微信复制）
            const items = cd.items;
            if (items) {
                const files = [];
                for (const it of items) {
                    if (it.type && it.type.indexOf("image/") === 0) {
                        const f = it.getAsFile();
                        if (f) files.push(f);
                    }
                }
                if (files.length) {
                    e.preventDefault();
                    this.addFiles(files);
                    return;
                }
            }

            // ② 在 Obsidian 文件浏览器里 Ctrl+C 复制的图片
            const obPaths = this.readObsidianDrag(cd);
            if (obPaths && obPaths.length) {
                e.preventDefault();
                this.addFromVaultPaths(obPaths);
            }
        }, true);

        this.runBtn.addEventListener("click", () => this.run());
        this.clearBtn.addEventListener("click", () => this.clearAll());
        this.refreshBtn.addEventListener("click", () => this.renderDataNote());
    }

    /* ---------- 图片 ---------- */

    /**
     * 读 Obsidian 内部拖拽携带的路径列表。
     * 文件浏览器拖拽时只写 "obsidian/files"，值是 {operation, paths: [...]}。
     */
    readObsidianDrag(dt) {
        const tryType = (t) => {
            try {
                const raw = dt.getData(t);
                if (!raw) return null;
                const o = JSON.parse(raw);
                if (o && Array.isArray(o.paths) && o.paths.length) return o.paths;
            } catch (e) { /* 不是这个格式 */ }
            return null;
        };
        return tryType("obsidian/files") || tryType("obsidian/file") || null;
    }

    /** 从库内路径（Obsidian 内部拖拽）加入待处理队列 */
    async addFromVaultPaths(paths) {
        const IMG_EXT = /\.(png|jpe?g|gif|webp|bmp|avif)$/i;
        let added = 0, skipped = 0;
        for (const p of paths) {
            const rel = normalizePath(String(p || "").trim());
            if (!rel) continue;
            if (!IMG_EXT.test(rel)) { skipped++; continue; }

            const af = this.app.vault.getAbstractFileByPath(rel);
            if (!(af instanceof TFile)) { skipped++; continue; }

            try {
                const buf = await this.app.vault.readBinary(af);
                const u8 = new Uint8Array(buf);
                const mediaType = this.guessMime(rel);
                this.images.push({
                    name: rel.split("/").pop(),
                    mediaType,
                    buffer: u8,
                    dataUrl: `data:${mediaType};base64,${this.toBase64(u8)}`,
                    // 已经是库内文件了，记下原路径，保存时可以直接复用不重复写
                    fromVault: rel,
                });
                added++;
            } catch (e) {
                skipped++;
            }
        }
        this.renderThumbs();
        if (added && skipped) {
            this.setProgress("ok", `✓ 已加入 ${added} 张图（跳过 ${skipped} 个非图片文件）`);
        } else if (added) {
            this.setProgress("ok", `✓ 已加入 ${added} 张图`);
        } else {
            this.setProgress("warn", "⚠ 拖进来的不是图片文件（只支持 png/jpg/gif/webp/bmp）");
        }
    }

    async addFiles(fileList) {
        if (!fileList || !fileList.length) {
            this.setProgress("warn", "⚠ 没收到文件");
            return;
        }
        const IMG_EXT = /\.(png|jpe?g|gif|webp|bmp|avif)$/i;
        let added = 0;
        for (const f of Array.from(fileList)) {
            // 某些来源 type 为空，用扩展名兜底
            const byType = f.type && f.type.indexOf("image/") === 0;
            const byExt = IMG_EXT.test(f.name || "");
            if (!byType && !byExt) continue;

            const arr = await f.arrayBuffer();
            const u8 = new Uint8Array(arr);
            const mediaType = byType ? f.type : this.guessMime(f.name || "");
            // Obsidian 桌面版有 Buffer，但稳妥起见用 Uint8Array 也行；
            // createBinary 接受 ArrayBuffer / Uint8Array / Buffer。
            this.images.push({
                name: f.name || `paste-${Date.now()}.png`,
                mediaType,
                buffer: u8,
                dataUrl: `data:${mediaType};base64,${this.toBase64(u8)}`,
            });
            added++;
        }
        this.renderThumbs();
        if (added) {
            this.setProgress("ok", `✓ 已加入 ${added} 张图`);
        } else {
            this.setProgress("warn", "⚠ 拖入的不是图片文件");
        }
    }

    guessMime(name) {
        const e = (name.split(".").pop() || "").toLowerCase();
        if (e === "jpg" || e === "jpeg") return "image/jpeg";
        if (e === "png") return "image/png";
        if (e === "gif") return "image/gif";
        if (e === "webp") return "image/webp";
        if (e === "bmp") return "image/bmp";
        return "image/png";
    }

    toBase64(u8) {
        // 大图分块处理，避免 String.fromCharCode 参数溢出
        let binary = "";
        const chunk = 0x8000;
        for (let i = 0; i < u8.length; i += chunk) {
            binary += String.fromCharCode.apply(null, u8.subarray(i, i + chunk));
        }
        return btoa(binary);
    }

    renderThumbs() {
        this.thumbsEl.empty();
        this.images.forEach((img, i) => {
            const t = this.thumbsEl.createDiv({ cls: "kg-thumb" });
            const el = t.createEl("img", { attr: { src: img.dataUrl } });
            el.addClass("kg-thumb-img");
            const del = t.createEl("button", { text: "×", cls: "kg-thumb-del" });
            del.addEventListener("click", () => {
                this.images.splice(i, 1);
                this.renderThumbs();
            });
        });
    }

    clearAll() {
        this.images = [];
        this.thoughtEl.value = "";
        this.renderThumbs();
        this.progressEl.empty();
    }

    updateModelHint() {
        const short = (this.plugin.settings.model || "").split("/").pop() || "?";
        this.modelHint.setText(short);
    }

    /* ---------- 右栏数据笔记 ---------- */

    async renderDataNote() {
        const path = normalizePath(this.plugin.settings.dataNote);
        const file = this.app.vault.getAbstractFileByPath(path);
        this.dataEl.empty();

        if (!(file instanceof TFile)) {
            // 文件不存在：显示引导 + 一个直接创建的按钮，而不是干瞪眼
            const box = this.dataEl.createDiv({ cls: "kg-empty" });
            box.createDiv({
                text: `还没有数据文件：${path}`,
            });
            const hint = box.createDiv({ cls: "kg-empty-sub" });
            hint.setText("第一次点「开始处理」会自动创建。也可以现在建一个空模板。");
            const btn = box.createEl("button", { text: "创建空模板" });
            btn.addEventListener("click", async () => {
                try {
                    await this.ensureFolder(path.slice(0, path.lastIndexOf("/")));
                    const tpl = this.buildOne("", []);
                    await this.app.vault.create(path, tpl);
                    new Notice("已创建 " + path.split("/").pop());
                    await this.renderDataNote();
                } catch (e) {
                    new Notice("创建失败：" + e.message);
                }
            });
            return;
        }
        const md = await this.app.vault.read(file);
        await MarkdownRenderer.render(this.app, md, this.dataEl, file.path, this);
    }

    /* ---------- 进度 ---------- */

    setProgress(kind, text) {
        this.progressEl.empty();
        const line = this.progressEl.createDiv({ cls: `kg-pline kg-p-${kind}` });
        line.setText(text);
    }

    appendProgress(kind, text) {
        const line = this.progressEl.createDiv({ cls: `kg-pline kg-p-${kind}` });
        line.setText(text);
        this.progressEl.scrollTop = this.progressEl.scrollHeight;
        return line;
    }

    /* ---------- 会话管理 ---------- */

    resolveSession() {
        const mode = this.plugin.settings.sessionMode;
        const today = todayStr();
        if (mode === "always-new") return { sessionId: null, isNew: true };
        if (mode === "forever") {
            return { sessionId: this.sessionId, isNew: !this.sessionId };
        }
        // daily
        if (this.sessionId && this.sessionDate === today) {
            return { sessionId: this.sessionId, isNew: false };
        }
        return { sessionId: null, isNew: true };
    }

    /* ---------- 主流程 ---------- */

    async run() {
        if (this.running) return;

        if (!this.images.length && !this.thoughtEl.value.trim()) {
            new Notice("请先贴图或写点心");
            return;
        }

        const key = readApiKey();
        if (!key) {
            this.setProgress("err", "✗ 找不到 DEEPSEEK_API_KEY（在 ~/.dsh/.credentials.yaml）");
            return;
        }

        this.running = true;
        this.runBtn.setAttr("disabled", "true");
        this.runBtn.setText("处理中…");
        this.progressEl.empty();

        try {
            // 1) 先存图（临时文件名）
            const savedPaths = this.images.length ? await this.saveImages() : [];
            if (savedPaths.length) {
                this.appendProgress("info", `▸ 已保存 ${savedPaths.length} 张截图`);
            }

            // 2) 让 AI 只做识图，返回 JSON（不落盘、不改名）
            let metas = [];
            if (savedPaths.length) {
                metas = await this.extract(savedPaths, key);
            }

            // 3) 插件自己改名（一次考试可能对应多张图）
            if (metas.length) {
                for (const m of metas) {
                    if (!m) continue;
                    if (!m.examType && !m.examTime) continue;

                    const idxs = this.imagesOf(m, savedPaths.length);

                    // 3a) 同一套卷有多张图 → 先拼接成一张
                    let picForRecord = null;
                    if (idxs.length > 1 && this.plugin.settings.stitchImages) {
                        const raw = idxs.map((i) => this.images[i])
                            .filter((im) => im && im.filePath)
                            .map((im) => im.filePath);
                        if (raw.length > 1) {
                            this.appendProgress("run", `▸ 拼接 ${raw.length} 张截图…`);
                            const st = await this.stitchImages(raw);
                            if (st) {
                                picForRecord = st;
                                this.appendProgress("ok", `  ✓ 已拼成一张`);
                            } else {
                                this.appendProgress("think", "  ⚠ 拼接失败，保留原图");
                            }
                        }
                    }

                    // 3b) 记录「这条考试最终用哪张图」——拼好的优先
                    m._finalPath = picForRecord ? picForRecord.path : null;

                    // 3c) 重命名原图（保留原图，方便追溯）
                    let seq = 0;
                    for (const idx of idxs) {
                        const img = this.images[idx];
                        if (!img) continue;
                        seq++;
                        const before = img.filePath;
                        const after = await this.renameImage(
                            img,
                            m.examType,
                            m.examTime,
                            seq
                        );
                        if (after && after !== before) {
                            this.appendProgress("run", `▸ 重命名 → ${after.split("/").pop()}`);
                        }
                    }

                    // 3d) 拼好的图也按规则改名
                    if (picForRecord) {
                        const stImg = { filePath: picForRecord.path, mediaType: picForRecord.mediaType };
                        const after = await this.renameImage(
                            stImg,
                            m.examType,
                            m.examTime,
                            null   // 不加序号，拼图就是主图
                        );
                        if (after) {
                            picForRecord.path = after;
                            m._finalPath = after;
                            this.appendProgress("run", `▸ 拼图 → ${after.split("/").pop()}`);
                        }
                    }
                }
            }

            // 4) 插件自己写表格 + 图表
            if (metas.length) {
                await this.writeAll(metas);
            }

            // 5) 刷新右栏
            await this.renderDataNote();
            this.setProgress("ok", "✓ 完成");
        } catch (e) {
            this.setProgress("err", `✗ ${e.message}`);
            console.error("[kaogong]", e);
        } finally {
            this.running = false;
            this.runBtn.removeAttribute("disabled");
            this.runBtn.setText("开始处理");
        }
    }

    /* ---------- 识图：只返回 JSON ---------- */

    buildExtractTask(imagePaths) {
        const lines = [];
        lines.push("【识图任务】只做识图，不要修改任何文件。");
        lines.push("");
        lines.push("下面这些是粉笔练习报告的截图：");
        imagePaths.forEach((p, i) => lines.push(`${i + 1}. ${p}`));
        lines.push("");
        lines.push("**重要：一次考试的报告常常被拆成上下几张截图**");
        lines.push("（上面一张有得分和试卷名，下面一张有题量和各模块）。");
        lines.push("判断是不是同一次考试，看「试卷名」和「交卷/模考时间」是否一致。");
        lines.push("**同一次考试的多张截图必须合并成一条记录，不要拆成多条。**");
        lines.push("");
        lines.push("输出一个 JSON 数组，**每个元素 = 一次考试**（不是一张图）：");
        lines.push("[");
        lines.push('  {"examType": "试卷名，原样抄",');
        lines.push('   "examTime": "交卷/模考时间，原样抄",');
        lines.push('   "date": "YYYY-MM-DD",');
        lines.push('   "kind": "国考" 或 "省考",');
        lines.push('   "score": 0.0, "questions": 0, "correct": 0, "wrong": 0, "minutes": 0,');
        lines.push('   "modules": [{"name":"","n":0,"right":0,"rate":0,"minutes":0}],');
        lines.push('   "images": [1, 2]}   // 这条记录用了第几张图（从 1 开始）');
        lines.push("]");
        lines.push("");
        lines.push("字段规则：");
        lines.push("1. **examType**：取「练习类型」或「模考试卷」那一行的完整值。");
        lines.push("   例如「粉笔2027国考行测模考大赛（第三十七季）」。");
        lines.push("   **页面顶部的大标题（「练习报告」「粉笔模考报告」）绝对不能当作 examType。**");
        lines.push("2. **examTime**：取「交卷时间」或「模考时间」的完整原文。");
        lines.push("   如果写成区间（如 2026.10.4 09:00-11:00），取**开始时间**，即 2026.10.4 09:00。");
        lines.push("3. **score**：页面顶部那个**最大的数字**（得分），如 77.7。");
        lines.push("   注意区分：同页还有「最高分」「平均分」，**那些不是得分。**");
        lines.push("4. **minutes**：总用时，**四舍五入到整数分钟**。");
        lines.push("   图上写「113分38秒」→ 114；写「107分钟」→ 107。");
        lines.push("   modules 里的 minutes 同理，都要整数。");
        lines.push("5. **rate**：只取百分比的数字部分，73% 写成 73。");
        lines.push("6. **modules**：必须包含图上出现的全部模块，按图上顺序，名称照抄。");
        lines.push("7. 看不出或没有的字段填 null，**不要猜**。");
        lines.push("8. **只输出 JSON 数组本身**，不要解释、不要代码块、不要写任何文件。");
        return lines.join("\n");
    }

    async extract(imagePaths, apiKey) {
        const task = this.buildExtractTask(imagePaths);
        this.appendProgress("run", "▸ 识别截图…");
        const text = await this.callDshText(task, apiKey);
        if (!text) throw new Error("识别没有返回内容");

        let arr;
        try {
            arr = this.parseJsonArray(text);
        } catch (e) {
            throw new Error("识别结果不是合法 JSON：" + String(text).slice(0, 160));
        }
        if (!Array.isArray(arr)) throw new Error("识别结果不是数组");

        // 兜底合并：万一模型还是按图拆了，这里按「日期+试卷名」再合一次
        return this.mergeByExam(arr);
    }

    /** 把「同一次考试被拆成多条」的记录合并 */
    mergeByExam(list) {
        const out = [];
        for (const m of list) {
            if (!m) continue;
            const key = this.normKey(m.date) + "|" + this.normKey(m.examType);
            const hit = out.find((x) =>
                this.normKey(x.date) + "|" + this.normKey(x.examType) === key);
            if (!hit) {
                const copy = Object.assign({}, m);
                copy.images = Array.isArray(m.images) ? m.images.slice() : [];
                out.push(copy);
                continue;
            }
            // 合并：谁有值就用谁，模块取多的那份
            if (hit.score == null && m.score != null) hit.score = m.score;
            if (hit.questions == null && m.questions != null) hit.questions = m.questions;
            if (hit.correct == null && m.correct != null) hit.correct = m.correct;
            if (hit.wrong == null && m.wrong != null) hit.wrong = m.wrong;
            if (hit.minutes == null && m.minutes != null) hit.minutes = m.minutes;
            if (hit.examTime == null && m.examTime != null) hit.examTime = m.examTime;
            if ((!hit.modules || !hit.modules.length) && m.modules && m.modules.length) {
                hit.modules = m.modules;
            }
            // 图片序号也要合并，否则只链接到第一张
            if (Array.isArray(m.images)) {
                m.images.forEach((n) => {
                    if (hit.images.indexOf(n) < 0) hit.images.push(n);
                });
            }
        }
        return out;
    }

    parseJsonArray(text) {
        let t = String(text || "").trim();
        t = t.replace(/^```(?:json)?/i, "").replace(/```$/i, "").trim();
        const a = t.indexOf("[");
        const b = t.lastIndexOf("]");
        if (a >= 0 && b > a) {
            const seg = t.slice(a, b + 1);
            try { return JSON.parse(seg); }
            catch (e) { return JSON.parse(seg.replace(/,\s*([\]}])/g, "$1")); }
        }
        // 也接受单个对象
        const c = t.indexOf("{");
        const d = t.lastIndexOf("}");
        if (c >= 0 && d > c) {
            const obj = JSON.parse(t.slice(c, d + 1));
            return [obj];
        }
        throw new Error("no json");
    }

    async saveImages() {
        const folder = normalizePath(this.plugin.settings.imageFolder);
        await this.ensureFolder(folder);

        const paths = [];
        for (let i = 0; i < this.images.length; i++) {
            const img = this.images[i];

            // 从库内拖进来的图：已经在库里了，不重复写一份
            if (img.fromVault) {
                const existed = this.app.vault.getAbstractFileByPath(img.fromVault);
                if (existed instanceof TFile) {
                    img.filePath = img.fromVault;
                    paths.push(img.fromVault);
                    continue;
                }
                // 原文件不在了就走普通流程重新写
                img.fromVault = null;
            }

            const ext = this.extOf(img.mediaType);
            const stem = `${todayStr()}-${String(i + 1).padStart(2, "0")}-${Date.now().toString(36)}`;
            const name = `${stem}.${ext}`;
            const full = normalizePath(`${folder}/${name}`);
            try {
                await this.app.vault.createBinary(full, img.buffer);
                img.filePath = full;
                paths.push(full);
            } catch (e) {
                // 同名文件已存在就换个名字
                const alt = normalizePath(`${folder}/${stem}-b.${ext}`);
                await this.app.vault.createBinary(alt, img.buffer);
                img.filePath = alt;
                paths.push(alt);
            }
        }
        return paths;
    }

    extOf(mediaType) {
        const m = (mediaType || "").toLowerCase();
        if (m === "image/jpeg" || m === "image/jpg") return "jpg";
        if (m === "image/png") return "png";
        if (m === "image/gif") return "gif";
        if (m === "image/webp") return "webp";
        if (m === "image/bmp") return "bmp";
        if (m === "image/avif") return "avif";
        const s = m.split("/")[1] || "png";
        return s.replace(/[^a-z0-9]/gi, "") || "png";
    }

    /* ---------- 文件名生成（方案 C：插件负责，AI 不参与） ---------- */

    /** 把交卷时间规整成 2026.10.11 22.08 */
    formatExamTime(raw) {
        const s = String(raw || "").trim();
        if (!s) return "";
        // 先抽出年月日与时分
        const m = /(\d{4})[-./年](\d{1,2})[-./月](\d{1,2})日?(?:[ T]+(\d{1,2})[:：.](\d{1,2}))?/.exec(s);
        if (!m) return s.replace(/[\\/:*?"<>|]/g, "_");
        const p2 = (x) => String(x).padStart(2, "0");
        let out = `${m[1]}.${p2(m[2])}.${p2(m[3])}`;
        if (m[4] != null && m[5] != null) {
            out += ` ${p2(m[4])}.${p2(m[5])}`;
        }
        return out;
    }

    /** 练习类型 + 交卷时间 → 文件名（同一套卷多张图时加 _2 _3） */
    buildImageName(examType, examTime, ext, seq) {
        const t = String(examType || "").trim().replace(/[\\/:*?"<>|]/g, "_");
        const d = this.formatExamTime(examTime);
        const parts = [];
        if (t) parts.push(t);
        if (d) parts.push(d);
        let stem = parts.join("+");
        if (!stem) stem = `未命名-${todayStr()}`;
        stem = stem.replace(/\+$/, "");
        if (seq && seq > 1) stem += `_${seq}`;
        return `${stem}.${ext || "jpg"}`;
    }

    /** 这次考试用到了哪几张图（下标从 0 开始） */
    imagesOf(meta, total) {
        const raw = Array.isArray(meta.images) ? meta.images : null;
        if (raw && raw.length) {
            const out = [];
            raw.forEach((n) => {
                const i = Number(n) - 1;
                if (Number.isInteger(i) && i >= 0 && i < total && out.indexOf(i) < 0) out.push(i);
            });
            if (out.length) return out;
        }
        // 模型没给 images 字段：全部图片都属于这一条（常见于只传一张）
        const all = [];
        for (let i = 0; i < total; i++) all.push(i);
        return all;
    }

    /**
     * 按新的文件名重命名已保存的截图。
     * 用 fileManager.renameFile 走 Obsidian 自己的链路（会自动更新链接）。
     */
    async renameImage(img, examType, examTime, seq) {
        const oldPath = img.filePath;
        if (!oldPath) return null;
        const ext = this.extOf(img.mediaType);
        const wanted = this.buildImageName(examType, examTime, ext, seq);
        const dir = oldPath.slice(0, oldPath.lastIndexOf("/"));
        let newPath = normalizePath(`${dir}/${wanted}`);

        if (newPath === oldPath) return oldPath;

        const oldFile = this.app.vault.getAbstractFileByPath(oldPath);
        if (!(oldFile instanceof TFile)) {
            // 文件不在（可能已被移动），保留原路径
            return oldPath;
        }

        // 目标已存在：换一个带序号的名字，避免覆盖别人的图
        let existing = this.app.vault.getAbstractFileByPath(newPath);
        let n = 1;
        while (existing instanceof TFile && existing.path !== oldPath && n < 20) {
            n++;
            const alt = this.buildImageName(examType, examTime, ext, (seq || 1) * 100 + n);
            newPath = normalizePath(`${dir}/${alt}`);
            existing = this.app.vault.getAbstractFileByPath(newPath);
        }

        try {
            if (this.app.fileManager && this.app.fileManager.renameFile) {
                await this.app.fileManager.renameFile(oldFile, newPath);
            } else {
                await this.app.vault.rename(oldFile, newPath);
            }
            img.filePath = newPath;
            return newPath;
        } catch (e) {
            console.error("[kaogong] rename failed:", e);
            return oldPath; // 失败就用原名，不中断
        }
    }

    async ensureFolder(p) {
        const parts = p.split("/");
        let cur = "";
        for (const seg of parts) {
            cur = cur ? `${cur}/${seg}` : seg;
            const af = this.app.vault.getAbstractFileByPath(cur);
            if (!af) {
                try { await this.app.vault.createFolder(cur); } catch (e) { /* 已存在 */ }
            }
        }
    }

    /* ---------- 多图拼接（ffmpeg vstack） ---------- */

    /**
     * 把同一套卷的几张截图垂直拼成一张。
     * 找不到 ffmpeg 或拼接失败时返回 null，调用方继续用原图。
     */
    stitchImages(paths) {
        return new Promise((resolve) => {
            if (!paths || paths.length < 2) return resolve(null);

            const ff = detectFfmpeg(this.plugin.settings.ffmpegPath);
            if (!ff) {
                this.appendProgress("think", "  ⚠ 未找到 ffmpeg，跳过拼接");
                return resolve(null);
            }

            const base = this.app.vault.adapter.getBasePath
                ? this.app.vault.adapter.getBasePath()
                : this.app.vault.adapter.basePath;

            const outRel = paths[0].replace(/\.(\w+)$/, "-stitched.$1");
            const outAbs = path.join(base, outRel);

            const args = ["-y"];
            for (const p of paths) args.push("-i", path.join(base, p));

            // 统一宽度到第一张的宽度，再垂直堆叠；高度用 -1 等比
            const filters = [];
            paths.forEach((_, i) => {
                filters.push(`[${i}:v]scale=iw:ih,setsar=1[v${i}]`);
            });
            const ins = paths.map((_, i) => `[v${i}]`).join("");
            filters.push(`${ins}vstack=inputs=${paths.length}[out]`);

            args.push(
                "-filter_complex", filters.join(";"),
                "-map", "[out]",
                "-frames:v", "1",
                "-update", "1",
                "-q:v", "2",
                outAbs
            );

            let err = "";
            let child;
            try {
                child = spawn(ff, args, { windowsHide: true });
            } catch (e) {
                return resolve(null);
            }

            child.stderr.on("data", (d) => { err += d; });
            child.on("error", () => resolve(null));
            child.on("close", async () => {
                try {
                    if (!fs.existsSync(outAbs)) return resolve(null);
                    const buf = fs.readFileSync(outAbs);
                    // 用 Obsidian 自己的 API 建文件，避免绕过索引
                    const existing = this.app.vault.getAbstractFileByPath(outRel);
                    if (existing instanceof TFile) {
                        await this.app.vault.modifyBinary(existing, buf);
                    } else {
                        await this.app.vault.createBinary(outRel, buf);
                    }
                    resolve({ path: outRel, buffer: buf, mediaType: "image/jpeg" });
                } catch (e) {
                    console.error("[kaogong] stitch write failed:", e);
                    resolve(null);
                }
            });
        });
    }

    /* ---------- 落盘：插件自己写，AI 不参与 ---------- */

    async writeAll(metas) {
        // 1) 把识别结果 + 图片路径合成记录
        const recs = [];
        metas.forEach((m) => {
            if (!m) return;

            // 图片链接优先级：拼好的主图 > 原图（全部列出）
            const links = [];
            if (m._finalPath) {
                const nm = m._finalPath.split("/").pop();
                if (links.indexOf(nm) < 0) links.push(nm);
            } else {
                const idxs = this.imagesOf(m, this.images.length);
                idxs.forEach((idx) => {
                    const img = this.images[idx];
                    if (img && img.filePath) {
                        const nm = img.filePath.split("/").pop();
                        if (links.indexOf(nm) < 0) links.push(nm);
                    }
                });
            }

            recs.push({
                date: this.normDate(m.date),
                title: String(m.examType || m.title || "").trim(),
                kind: this.normKind(m.kind, m.examType),
                score: m.score == null ? null : Number(m.score),
                modules: (m.modules || [])
                    .filter((x) => x && x.name)
                    .map((x) => ({
                        name: String(x.name).trim(),
                        rate: x.rate == null ? null : Number(x.rate),
                        minutes: x.minutes == null ? null : Math.round(Number(x.minutes)),
                    })),
                image: links.map((n) => `[[${n}]]`).join(" "),
            });
        });
        if (!recs.length) {
            this.appendProgress("warn", "⚠ 没有可写入的记录");
            return;
        }

        // 2) 只写一个文件：考公数据.md（表格 + 图表都在这）
        const dataPath = normalizePath(this.plugin.settings.dataNote);
        const dataFile = this.app.vault.getAbstractFileByPath(dataPath);

        if (dataFile instanceof TFile) {
            // process() is atomic: a concurrent edit by another plugin or by the
            // user cannot be clobbered by a read-then-modify race.
            await this.app.vault.process(dataFile, (before) => this.buildOne(before, recs));
        } else {
            const after = this.buildOne("", recs);
            await this.ensureFolder(dataPath.slice(0, dataPath.lastIndexOf("/")));
            await this.app.vault.create(dataPath, after);
        }
        this.appendProgress("run", `▸ 已更新 ${dataPath.split("/").pop()}`);

        // 3) 日记（可选）
        if (this.plugin.settings.writeDiary) {
            await this.appendDiary(recs);
        }

        // 汇报
        recs.forEach((r) => {
            const weak = r.modules.slice().filter((m) => m.rate != null)
                .sort((a, b) => a.rate - b.rate)[0];
            this.appendProgress("text",
                `  ${r.title}：${r.score} 分` + (weak ? `（最弱 ${weak.name} ${weak.rate}%）` : ""));
        });
    }

    /**
     * 单文件生成：考公数据.md = 标题 + 两张表格 + 两张图 + 最近记录
     * 表格是唯一数据源，图表从表格算出来。
     */
    buildOne(existing, recs) {
        const lines = String(existing || "").split(/\r?\n/);
        const tables = this.findTables(lines);
        let gkTbl = null, skTbl = null;
        for (const t of tables) {
            const sec = this.sectionOf(lines, t.start);
            if (/国考/.test(sec) && !gkTbl) gkTbl = t;
            if (/省考/.test(sec) && !skTbl) skTbl = t;
        }

        const gkNew = recs.filter((r) => r.kind !== "省考");
        const skNew = recs.filter((r) => r.kind === "省考");

        const gkRes = this.rebuildTable(gkTbl, gkNew);
        const skRes = this.rebuildTable(skTbl, skNew);

        // 合成完整文件（不依赖旧文件的其他段落，格式由插件统一维护）
        const out = [];
        out.push("# 考公数据");
        out.push("");
        out.push("> 本页由「考公工作台」自动维护：上面是数据表，下面是图表。表格可以直接手改，下次运行会按表格重画图表。");
        out.push("");
        out.push("## 国考试卷");
        out.push("");
        out.push(...gkRes.rows);
        out.push("");
        out.push("## 省考试卷");
        out.push("");
        out.push(...skRes.rows);
        out.push("");
        out.push("---");
        out.push("");
        out.push("## 总分趋势");
        out.push("");
        out.push(...this.chartScore(gkRes.records, skRes.records));
        out.push("");
        out.push("## 各模块正确率（最近一次）");
        out.push("");
        out.push(...this.chartModules(gkRes.records, skRes.records));
        out.push("");
        out.push("## 最近记录");
        out.push("");
        out.push("| 日期 | 试卷 | 得分 |");
        out.push("| --- | --- | --- |");
        const all = gkRes.records.concat(skRes.records)
            .sort((a, b) => String(a.date).localeCompare(String(b.date)));
        const recent = all.slice().reverse().slice(0, 10);
        if (recent.length) {
            recent.forEach((r) => out.push(`| ${r.date} | ${r.title} | ${r.score} |`));
        } else {
            out.push("| — | — | — |");
        }
        out.push("");
        return out.join("\n");
    }

    mergeChrono(gk, sk) {
        const all = [];
        gk.forEach((r) => all.push({ r, kind: "国考" }));
        sk.forEach((r) => all.push({ r, kind: "省考" }));
        all.sort((a, b) => String(a.r.date).localeCompare(String(b.r.date)));
        return all;
    }

    chartScore(gk, sk) {
        const all = this.mergeChrono(gk, sk);
        const usable = all.filter((x) => isFinite(parseFloat(x.r.score)));
        const fence = "```";
        return [
            fence + "mermaid",
            "xychart-beta",
            `    title "历次行测模考总分趋势（共 ${usable.length} 套）"`,
            "    x-axis [" + (usable.length ? usable.map((x) => `"${this.mmdd(x.r.date)}"`).join(", ") : '"暂无"') + "]",
            "    y-axis \"得分\" 0 --> 100",
            "    line [" + (usable.length ? usable.map((x) => parseFloat(x.r.score)).join(", ") : "0") + "]",
            fence,
        ];
    }

    chartModules(gk, sk) {
        const all = this.mergeChrono(gk, sk);
        const latest = all.length ? all[all.length - 1] : null;
        const parseRate = (t) => {
            const m = /(\d+(?:\.\d+)?)\s*%/.exec(String(t || ""));
            return m ? parseFloat(m[1]) : null;
        };
        const mods = [], rates = [];
        if (latest) {
            Object.keys(latest.r.cells).forEach((name) => {
                const v = parseRate(latest.r.cells[name]);
                if (v != null) { mods.push(name); rates.push(v); }
            });
        }
        const fence = "```";
        return [
            fence + "mermaid",
            "xychart-beta",
            `    title "${latest ? String(latest.r.title).replace(/"/g, "'") + " 各模块正确率" : "暂无记录"}"`,
            "    x-axis [" + (mods.length ? mods.map((m) => `"${m}"`).join(", ") : '"暂无"') + "]",
            "    y-axis \"正确率 (%)\" 0 --> 100",
            "    line [" + (rates.length ? rates.join(", ") : "0") + "]",
            fence,
        ];
    }

    normDate(d) {
        const m = /(\d{4})[-./年](\d{1,2})[-./月](\d{1,2})/.exec(String(d || ""));
        if (!m) return todayStr();
        const p2 = (x) => String(x).padStart(2, "0");
        return `${m[1]}-${p2(m[2])}-${p2(m[3])}`;
    }

    normKind(kind, title) {
        const t = String(title || "");
        if (/省考|省属|市考|区考/.test(t)) return "省考";
        if (/国考/.test(t)) return "国考";
        return kind === "省考" ? "省考" : "国考";
    }

    /** 单元格格式：正确率% / 用时分钟 */
    cellOf(mod) {
        const r = mod.rate == null ? "" : String(mod.rate);
        const m = mod.minutes == null ? "" : String(mod.minutes);
        if (!r && !m) return "";
        return `${r}% / ${m}分钟`;
    }

    rebuildTable(tbl, newOnes) {
        const CANON = ["政治理论", "常识判断", "言语理解与表达", "数量关系", "判断推理", "资料分析"];
        let modCols = [];
        let hasImage = true;
        let old = [];

        if (tbl) {            const head = tbl.header;
            const iDate = head.indexOf("日期");
            const iTitle = head.indexOf("试卷");
            const iScore = head.indexOf("得分");
            const iImg = head.indexOf("图片链接");
            hasImage = iImg >= 0;
            head.forEach((h, i) => {
                if (!h) return;
                if (i === iDate || i === iTitle || i === iScore || i === iImg) return;
                modCols.push(h);
            });
            old = tbl.rows.map((row) => {
                const cells = {};
                modCols.forEach((c, ci) => {
                    const idx = head.indexOf(c);
                    cells[c] = row[idx] || "";
                });
                return {
                    date: (row[iDate] || "").trim(),
                    title: (row[iTitle] || "").trim(),
                    score: (row[iScore] || "").trim(),
                    cells,
                    image: iImg >= 0 ? (row[iImg] || "").trim() : "",
                };
            }).filter((r) => r.date || r.title || r.score);
        }

        for (const n of newOnes) {
            const cells = {};
            n.modules.forEach((m) => { cells[m.name] = this.cellOf(m); });
            const rec = {
                date: n.date,
                title: n.title,
                score: n.score == null ? "" : String(n.score),
                cells,
                image: n.image || "",
            };
            const key = this.normKey(rec.date) + "|" + this.normKey(rec.title);
            let found = -1;
            old.forEach((r, i) => {
                if (this.normKey(r.date) + "|" + this.normKey(r.title) === key) found = i;
            });
            if (found >= 0) old[found] = rec; else old.push(rec);
            Object.keys(cells).forEach((name) => {
                if (name && modCols.indexOf(name) < 0) modCols.push(name);
            });
        }

        // 模块列排序
        modCols.sort((a, b) => {
            const ia = CANON.indexOf(a), ib = CANON.indexOf(b);
            if (ia < 0 && ib < 0) return 0;
            if (ia < 0) return 1;
            if (ib < 0) return -1;
            return ia - ib;
        });

        // 表格为空（新建或全是占位行）时，补齐六个标准模块列，
        // 避免列数随识别结果飘动，也让空表有完整表头。
        if (modCols.length === 0 || (!tbl && modCols.length) || (tbl && old.length === 0)) {
            CANON.forEach((c) => { if (modCols.indexOf(c) < 0) modCols.push(c); });
            modCols.sort((a, b) => CANON.indexOf(a) - CANON.indexOf(b));
        }

        old.sort((a, b) => String(a.date).localeCompare(String(b.date)));

        // 渲染
        const head = ["日期", "试卷", "得分"].concat(modCols);
        if (hasImage) head.push("图片链接");
        const matrix = [head];
        for (const r of old) {
            const row = [r.date, r.title, r.score];
            modCols.forEach((m) => row.push(r.cells[m] || ""));
            if (hasImage) row.push(r.image);
            matrix.push(row);
        }

        const widths = head.map((_, i) => {
            let w = 3;
            matrix.forEach((row) => { w = Math.max(w, this.dispWidth(row[i] || "")); });
            return w;
        });
        const pads = (s, w) => {
            s = String(s == null ? "" : s);
            const d = w - this.dispWidth(s);
            return d > 0 ? s + " ".repeat(d) : s;
        };
        const rows = matrix.map((row) =>
            "| " + row.map((c, i) => pads(c, widths[i])).join(" | ") + " |");
        const sep = "| " + widths.map((w) => "-".repeat(Math.max(3, w))).join(" | ") + " |";
        rows.splice(1, 0, sep);

        if (!old.length) {
            const cols = modCols.length + 3 + (hasImage ? 1 : 0);
            rows.push("|" + new Array(cols + 1).join("  |"));
        }

        return { rows, records: old };
    }

    normKey(s) {
        return String(s || "").replace(/\s+/g, "").replace(/（/g, "(").replace(/）/g, ")").toLowerCase();
    }

    dispWidth(s) {
        let w = 0;
        for (const ch of String(s || "")) {
            const cp = ch.codePointAt(0);
            const wide = (cp >= 0x1100 && (cp <= 0x115f || (cp >= 0x2e80 && cp <= 0xa4cf) ||
                (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) ||
                (cp >= 0xfe30 && cp <= 0xfe6f) || (cp >= 0xff00 && cp <= 0xff60) ||
                (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x20000 && cp <= 0x3fffd)));
            w += wide ? 2 : 1;
        }
        return w;
    }

    sectionOf(lines, idx) {
        for (let i = idx - 1; i >= 0; i--) {
            const m = /^##\s+(.+?)\s*$/.exec(lines[i]);
            if (m) return m[1];
        }
        return "";
    }

    findTables(lines) {
        const out = [];
        for (let i = 0; i < lines.length; i++) {
            if (String(lines[i]).trim().charAt(0) !== "|") continue;
            if (i + 1 >= lines.length || !this.isSepRow(lines[i + 1])) continue;
            const header = this.splitRow(lines[i]);
            let j = i + 2;
            const rows = [];
            while (j < lines.length && String(lines[j]).trim().charAt(0) === "|") {
                rows.push(this.splitRow(lines[j]));
                j++;
            }
            out.push({ start: i, end: j - 1, header, rows });
            i = j;
        }
        return out;
    }

    splitRow(line) {
        let t = String(line).trim();
        if (t.charAt(0) === "|") t = t.slice(1);
        if (t.charAt(t.length - 1) === "|") t = t.slice(0, -1);
        return t.split("|").map((x) => x.trim());
    }

    isSepRow(line) {
        const t = String(line).trim();
        if (t.charAt(0) !== "|") return false;
        return /^\|[\s:\-|]+\|?$/.test(t) && t.indexOf("-") >= 0 && !/[^\s:\-|]/.test(t);
    }

    mmdd(d) {
        const m = /(\d{4})-(\d{1,2})-(\d{1,2})/.exec(String(d || ""));
        if (!m) return String(d || "?");
        return String(parseInt(m[2], 10)).padStart(2, "0") + "-" + String(parseInt(m[3], 10)).padStart(2, "0");
    }

    async appendDiary(recs) {
        try {
            const dir = normalizePath("10_Daily（日记+记录）");
            const path = `${dir}/${todayStr()}.md`;
            const f = this.app.vault.getAbstractFileByPath(path);
            const block = ["", "### 考公记录（工作台写入）", ""]
                .concat(recs.map((r) => {
                    const mods = r.modules.filter((m) => m.rate != null)
                        .map((m) => `${m.name} ${m.rate}%`).join("、");
                    return `- ${r.title}：**${r.score} 分**` + (mods ? `｜${mods}` : "");
                })).join("\n") + "\n";

            if (f instanceof TFile) {
                // Atomic read-modify-write, so the user editing today's note in
                // another pane is not overwritten.
                await this.app.vault.process(f, (old) => {
                    const marker = "### 关联笔记";
                    const at = old.indexOf(marker);
                    return at >= 0
                        ? old.slice(0, at) + block.trimStart() + "\n" + old.slice(at)
                        : old.replace(/\s*$/, "") + "\n" + block;
                });
            } else {
                await this.ensureFolder(dir);
                const head = `---\ndate: ${todayStr()}\ntags:\n  - daily/总结\n---\n\n# 今日总结 — ${todayStr()}\n\n`;
                await this.app.vault.create(path, head + block);
            }
            this.appendProgress("run", `▸ 已追加日记`);
        } catch (e) {
            this.appendProgress("think", `  ⚠ 日记写入失败：${e.message}`);
        }
    }


    /** 返回纯文本结果；失败抛错。用于「只要 JSON」的识图任务。 */
    callDshText(task, apiKey) {
        return new Promise((resolve, reject) => {
            this.spawnDsh(task, apiKey, null, {
                onFinal: (text) => resolve(text),
                onFail: (msg) => reject(new Error(msg)),
            });
        });
    }

    callDsh(task, apiKey, sessionId) {
        return new Promise((resolve) => {
            this.spawnDsh(task, apiKey, sessionId, {
                onFinal: () => resolve(true),
                onFail: () => resolve(false),
            });
        });
    }

    spawnDsh(task, apiKey, sessionId, { onFinal, onFail }) {
        const dshPath = this.plugin.settings.dshPath;
        const vaultPath = this.app.vault.adapter.getBasePath
            ? this.app.vault.adapter.getBasePath()
            : this.app.vault.adapter.basePath;

        const args = ["headless", "--json"];
        if (sessionId) args.push("--session-id", sessionId);
        args.push("-");

        if (sessionId) this.appendProgress("info", "▸ 续用会话");
        let spinEl = this.appendProgress("run", "▸ 启动 dsh…");

        const useShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(dshPath);
        const spawnCmd = useShell ? `"${dshPath}"` : dshPath;

        // Reject shell metacharacters before they reach the shell. On Windows,
        // spawning a .cmd/.bat requires shell: true (Node cannot execute them
        // otherwise), which means the path would be interpreted by cmd.exe.
        // isSafeDshPath() therefore blocks & | < > ^ " ` % ! ; and newlines,
        // so a user-configured path cannot inject an extra command.
        if (!isSafeDshPath(dshPath)) {
            spinEl.setText("✗ dsh 路径不合法");
            this.appendProgress("err", "路径里不能有 & | < > ^ \" ` % ! ; 等字符，请在设置里改正。");
            onFail("dsh 路径不合法");
            return;
        }

        let child;
        try {
            child = spawn(spawnCmd, args, {
                cwd: vaultPath,
                env: Object.assign({}, process.env, {
                    DEEPSEEK_API_KEY: apiKey,
                    ELECTRON_RUN_AS_NODE: "1",
                    // 沙箱保持 workspace-write（AI 只能写，不能删）；
                    // 重命名与落盘由插件自己做，不依赖 AI 的删除权限。
                }),
                windowsHide: true,
                shell: useShell,
                stdio: ["pipe", "pipe", "pipe"],
            });
        } catch (e) {
            spinEl.setText(`✗ 无法启动 dsh：${e.message}`);
            onFail(`无法启动 dsh：${e.message}`);
            return;
        }

        let buf = "";
        let sawFinal = false;
        let finalText = "";
        let newSessionId = null;
        let errBuf = "";
        let lastErr = "";

        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk) => {
            buf += chunk;
            let idx;
            while ((idx = buf.indexOf("\n")) >= 0) {
                const line = buf.slice(0, idx).trim();
                buf = buf.slice(idx + 1);
                if (!line) continue;
                let ev;
                try { ev = JSON.parse(line); } catch (e) { continue; }

                if (ev.type === "session" && ev.sessionId) {
                    newSessionId = ev.sessionId;
                } else if (ev.type === "tool_call") {
                    spinEl.setText(`▸ ${this.describeTool(ev)}`);
                    spinEl = this.appendProgress("run", "▸ …");
                } else if (ev.type === "tool_result" && ev.status === "error") {
                    const m = String(ev.result || "").slice(0, 100);
                    if (m) this.appendProgress("think", `  ⚠ ${m}`);
                } else if (ev.type === "status" && ev.phase === "turn_end") {
                    if (ev.reason && ev.reason.kind === "error") {
                        lastErr = (ev.reason.error && ev.reason.error.message) || "未知错误";
                    }
                } else if (ev.type === "thinking" && ev.text) {
                    const t = ev.text.trim().slice(0, 80);
                    if (t) this.appendProgress("think", `  💭 ${t}`);
                } else if (ev.type === "text" && ev.text) {
                    const t = ev.text.trim();
                    if (t) this.appendProgress("text", `  ${t.slice(0, 120)}`);
                } else if (ev.type === "final") {
                    sawFinal = true;
                    finalText = ev.text || "";
                }
            }
        });

        child.stderr.setEncoding("utf8");
        child.stderr.on("data", (d) => { errBuf += d; });

        child.on("error", (e) => {
            spinEl.setText(`✗ dsh 启动失败：${e.message}`);
            onFail(`dsh 启动失败：${e.message}`);
        });

        child.on("close", () => {
            try { spinEl.remove(); } catch (e) { /* 元素可能已被清空 */ }
            if (newSessionId) {
                this.sessionId = newSessionId;
                this.sessionDate = todayStr();
            }
            if (lastErr) {
                this.appendProgress("err", `✗ ${lastErr.slice(0, 220)}`);
                onFail(lastErr);
                return;
            }
            if (!sawFinal) {
                const msg = (errBuf || "").trim().split("\n").slice(-2).join(" ");
                this.appendProgress("err", `✗ 未收到完成信号${msg ? "：" + msg.slice(0, 180) : ""}`);
                onFail(msg || "未收到完成信号");
                return;
            }
            onFinal(finalText);
        });

        child.stdin.write(task);
        child.stdin.end();
    }

    describeTool(ev) {
        const t = (ev.tool || "").toLowerCase();
        const input = ev.input || {};
        const target = input.file_path || input.path || input.command || "";
        const short = String(target).split(/[\\/]/).pop() || "";
        if (t.indexOf("read") >= 0) return `读取 ${short}`;
        if (t.indexOf("write") >= 0) return `写入 ${short}`;
        if (t.indexOf("edit") >= 0 || t.indexOf("replace") >= 0) return `修改 ${short}`;
        if (t.indexOf("glob") >= 0 || t.indexOf("grep") >= 0 || t.indexOf("search") >= 0) return `搜索 ${short}`;
        if (t.indexOf("bash") >= 0 || t.indexOf("pwsh") >= 0 || t.indexOf("shell") >= 0) return `执行命令`;
        if (t.indexOf("present") >= 0) return `整理结果`;
        return `调用 ${ev.tool}`;
    }
}

/* ============ 设置页 ============ */

class WorkbenchSettingTab extends PluginSettingTab {
    constructor(app, plugin) {
        super(app, plugin);
        this.plugin = plugin;
    }

    display() {
        const { containerEl } = this;
        containerEl.empty();

        // No top-level heading: everything here is already under Settings →
        // 考公工作台, so a plugin-name heading would just repeat itself.

        new Setting(containerEl)
            .setName("dsh 路径")
            .setDesc("DeepSeek Harness 命令行入口。留空或点「自动探测」即可。不能含 & | < > ^ \" 等字符。")
            .addText((t) => {
                t.setPlaceholder("留空 = 自动探测")
                    .setValue(this.plugin.settings.dshPath)
                    .onChange(async (v) => {
                        const p = v.trim();
                        if (p && !isSafeDshPath(p)) {
                            new Notice("路径含非法字符（& | < > ^ \" 等），已忽略这次修改");
                            return;
                        }
                        this.plugin.settings.dshPath = p;
                        await this.plugin.saveSettings();
                    });
            })
            .addButton((b) =>
                b.setButtonText("自动探测").onClick(async () => {
                    const found = detectDshPath(this.plugin.settings.dshPath);
                    if (found) {
                        this.plugin.settings.dshPath = found;
                        await this.plugin.saveSettings();
                        new Notice("已找到：" + found);
                        this.display();
                    } else {
                        new Notice("没找到 dsh，请手动填写完整路径");
                    }
                })
            )
            .addButton((b) =>
                b.setButtonText("测试").onClick(() => {
                    const p = this.plugin.settings.dshPath;
                    if (!p) return new Notice("路径为空");
                    if (!isSafeDshPath(p)) return new Notice("路径含非法字符");
                    new Notice(fs.existsSync(p) ? "✓ 文件存在：" + p : "✗ 找不到文件：" + p);
                })
            );

        new Setting(containerEl)
            .setName("模型")
            .setDesc("默认 deepseek:deepseek-official/deepseek-flash。想换 Pro 就改成 deepseek-v4-pro。")
            .addText((t) =>
                t.setPlaceholder("deepseek:deepseek-official/deepseek-flash")
                    .setValue(this.plugin.settings.model)
                    .onChange(async (v) => {
                        this.plugin.settings.model = v.trim();
                        await this.plugin.saveSettings();
                    })
            );

        new Setting(containerEl)
            .setName("会话模式")
            .setDesc("决定每次点按钮时是否复用之前的对话。")
            .addDropdown((d) =>
                d.addOption("daily", "每天一组（推荐，省 token）")
                    .addOption("always-new", "每次新建（最干净）")
                    .addOption("forever", "永久续用一个")
                    .setValue(this.plugin.settings.sessionMode)
                    .onChange(async (v) => {
                        this.plugin.settings.sessionMode = v;
                        await this.plugin.saveSettings();
                    })
            );

        new Setting(containerEl)
            .setName("截图保存目录")
            .setDesc("相对于库根目录。")
            .addText((t) =>
                t.setValue(this.plugin.settings.imageFolder)
                    .onChange(async (v) => {
                        this.plugin.settings.imageFolder = v.trim();
                        await this.plugin.saveSettings();
                    })
            );

        new Setting(containerEl)
            .setName("数据笔记")
            .setDesc("唯一的数据文件：上面是成绩表格，下面是图表。右栏也显示它。")
            .addText((t) =>
                t.setValue(this.plugin.settings.dataNote)
                    .onChange(async (v) => {
                        this.plugin.settings.dataNote = v.trim();
                        await this.plugin.saveSettings();
                    })
            );

        new Setting(containerEl)
            .setName("同时写今日日记")
            .setDesc("勾选后，每次记录会往当天日记追加一段。")
            .addToggle((t) =>
                t.setValue(this.plugin.settings.writeDiary)
                    .onChange(async (v) => {
                        this.plugin.settings.writeDiary = v;
                        await this.plugin.saveSettings();
                    })
            );

        new Setting(containerEl)
            .setName("自动重命名截图")
            .setDesc("把截图改成「练习类型+交卷时间」，例如：2027年国考第三十六季行测模考大赛（副省级）+2026.10.11 22.08.jpg")
            .addToggle((t) =>
                t.setValue(this.plugin.settings.renameImages)
                    .onChange(async (v) => {
                        this.plugin.settings.renameImages = v;
                        await this.plugin.saveSettings();
                    })
            );

        new Setting(containerEl)
            .setName("自动拼接截图")
            .setDesc("同一次考试被拆成上下几张截图时，用 ffmpeg 垂直拼成一张。原图会保留。")
            .addToggle((t) =>
                t.setValue(this.plugin.settings.stitchImages)
                    .onChange(async (v) => {
                        this.plugin.settings.stitchImages = v;
                        await this.plugin.saveSettings();
                    })
            );

        new Setting(containerEl)
            .setName("ffmpeg 路径")
            .setDesc("留空 = 自动探测。找不到 ffmpeg 时只跳过拼接，其他功能照常。")
            .addText((t) =>
                t.setPlaceholder("留空 = 自动探测")
                    .setValue(this.plugin.settings.ffmpegPath || "")
                    .onChange(async (v) => {
                        this.plugin.settings.ffmpegPath = v.trim();
                        await this.plugin.saveSettings();
                    })
            )
            .addButton((b) =>
                b.setButtonText("测试").onClick(() => {
                    const ff = detectFfmpeg(this.plugin.settings.ffmpegPath);
                    new Notice(ff ? "✓ 找到：" + ff : "✗ 没找到 ffmpeg（拼接功能将跳过）");
                })
            );

        const info = containerEl.createDiv({ cls: "kg-setting-note" });
        info.setText("API Key 不会存在插件设置里，每次运行从 ~/.dsh/.credentials.yaml 读取。所有路径都相对于库根目录。");
    }
}

module.exports = KaogongWorkbench;
