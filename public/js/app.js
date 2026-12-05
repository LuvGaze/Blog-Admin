/* ============================================================
   博客管理后台前端（admin/public）
   - 登录鉴权：POST /api/auth/login → Bearer token（localStorage）
   - 内容管理：15 个内容模块（含文件夹分组与笔记本），FieldDef 动态渲染表单（YAML 引号保留写回由后端保证）
   - 配置管理：24 个配置 target，TS-AST 字段按 keyPath 折叠渲染、数组增删拖拽、媒体预览
   - 备份恢复：模块级备份列表 + 恢复
   ============================================================ */
"use strict";

/* ─────────── 全局状态 ─────────── */
const state = {
    token: null,
    modules: [],            // GET /api/modules
    module: null,           // 当前内容模块元数据
    nb: null,               // 当前笔记本（详情视图）
    note: null,             // 当前正在编辑的笔记
    groupCache: [],         // 当前模块的分组列表（分组模块用）
    targets: [],            // GET /api/config
    target: null,           // 当前配置 target 读取结果
    changes: new Map(),     // keyPath -> {value, hasQuote}
    navTree: [],            // 导航菜单树工作副本（专用树形编辑器）
    navCollapsed: new Set(),// 折叠节点的路径集合
    navSelected: null,      // 当前选中节点的路径数组（如 [0,2]），null=未选中
    navDirty: false,        // 导航树是否有未保存修改
};

/* ─────────── 工具函数 ─────────── */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const esc = (s) =>
    String(s ?? "").replace(/[&<>"']/g, (c) => ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;"
    }[c]));

/** 条目 id 编码：分组目录/文件名中的 / 编码为 %2F，保证作为单段路由参数传递 */
const encId = (id) => encodeURIComponent(String(id ?? ""));

function fmtSize(n) {
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

function toast(msg, type = "") {
    const el = document.createElement("div");
    el.className = `toast ${type}`;
    el.textContent = msg;
    $("#toast-root").appendChild(el);
    setTimeout(() => el.remove(), 3600);
}

/* ─────────── API 封装 ─────────── */
async function api(path, opts = {}) {
    const headers = {"Content-Type": "application/json", ...(opts.headers || {})};
    if (state.token) headers.Authorization = `Bearer ${state.token}`;
    let res;
    try {
        res = await fetch(path, {...opts, headers, body: opts.body ? JSON.stringify(opts.body) : undefined});
    } catch {
        throw new Error("网络请求失败，请确认后台服务已启动");
    }
    let data = null;
    try {
        data = await res.json();
    } catch { /* 非 JSON 响应 */
    }
    if (res.status === 401 && !path.includes("/auth/")) {
        logout("登录已过期，请重新登录");
        throw new Error("登录已过期");
    }
    if (!res.ok) {
        throw new Error(data?.error || `请求失败（HTTP ${res.status}）`);
    }
    return data;
}

/* ─────────── 弹窗 ─────────── */
function openModal(title, bodyHtml, footHtml = "") {
    $("#modal-title").textContent = title;
    $("#modal-body").innerHTML = bodyHtml;
    $("#modal-foot").innerHTML = footHtml;
    $("#modal-mask").classList.remove("hidden");
}

function closeModal() {
    $("#modal-mask").classList.add("hidden");
}

function confirmModal(title, message, onOk) {
    openModal(
        title,
        `<p style="font-size:15px;line-height:1.9;">${message}</p>`,
        `<button class="btn btn-sm" data-close>取消</button>
     <button class="btn btn-sm btn-danger" data-ok>确定</button>`,
    );
    $("#modal-foot [data-close]").onclick = closeModal;
    $("#modal-foot [data-ok]").onclick = () => {
        closeModal();
        onOk();
    };
}

/* ─────────── 视图切换 ─────────── */
function showLogin(msg = "") {
    $("#view-main").classList.add("hidden");
    $("#view-login").classList.remove("hidden");
    $("#login-hint").textContent = msg;
}

function showMain() {
    $("#view-login").classList.add("hidden");
    $("#view-main").classList.remove("hidden");
}

function switchTab(name) {
    $$(".appbar-tabs a[data-tab]").forEach((a) => a.classList.toggle("active", a.dataset.tab === name));
    $("#tab-content").classList.toggle("hidden", name !== "content");
    $("#tab-config").classList.toggle("hidden", name !== "config");
}

function logout(msg = "") {
    state.token = null;
    localStorage.removeItem("blog_admin_token");
    showLogin(msg);
}

/* ─────────── 登录 ─────────── */
async function doLogin(password) {
    const data = await api("/api/auth/login", {method: "POST", body: {password}});
    state.token = data.token;
    localStorage.setItem("blog_admin_token", JSON.stringify({token: data.token, expiresAt: data.expiresAt}));
    showMain();
    toast("登录成功，欢迎回来 ✏️", "ok");
    initMain();
}

/* ─────────── 内容管理：模块导航 ─────────── */
async function loadModules() {
    const data = await api("/api/modules");
    state.modules = data.modules;
    const nav = $("#module-nav");
    nav.innerHTML = state.modules
        .map(
            (m, i) => `<button class="nav-item" data-module="${esc(m.id)}">
        <span class="no">${i + 1}</span><span>${esc(m.name)}</span>
      </button>`,
        )
        .join("");
    $$(".nav-item", nav).forEach((b) => (b.onclick = () => selectModule(b.dataset.module)));
    $("#module-count").textContent = `共 ${state.modules.length} 个`;
}

async function selectModule(id) {
    state.module = state.modules.find((m) => m.id === id) || null;
    state.nb = null;
    state.note = null;
    $$("#module-nav .nav-item").forEach((b) => b.classList.toggle("active", b.dataset.module === id));
    if (!state.module) return;
    await renderModuleList();
}

/* ─────────── 内容管理：列表 ─────────── */
function setPanelTitle(text) {
    $("#content-panel-title").textContent = text;
}

function setPanelButtons(showCreate, showBackups) {
    $("#btn-create").classList.toggle("hidden", !showCreate);
    $("#btn-backups").classList.toggle("hidden", !showBackups);
}

async function renderModuleList() {
    const m = state.module;
    setPanelTitle(`${m.name} · 列表`);
    setPanelButtons(!m.isSingleFile, true);
    $("#btn-create").onclick = () => openCreate();
    $("#btn-backups").onclick = openBackups;
    const [data, groups] = await Promise.all([
        api(`/api/content/${m.id}`),
        m.grouped ? api(`/api/content/${m.id}/groups`) : Promise.resolve([]),
    ]);
    state.groupCache = groups;
    const panel = $("#content-panel");
    if (m.isNotebooks) {
        panel.innerHTML = renderNotebooks(data);
        bindNotebookCards(panel);
        return;
    }
    if (m.grouped) {
        panel.innerHTML = renderGroupedSections(m, data, groups);
        bindGroupSections(panel);
        bindCardGrid(panel);
        return;
    }
    if (!data.length) {
        panel.innerHTML = `<div class="empty-hint">这里空空如也 ~ 点击右上角「＋ 新建」添加第一篇</div>`;
        return;
    }
    panel.innerHTML = renderModuleCards(m, data);
    bindCardGrid(panel);
}

/* ─────────── 内容管理：文件夹分组（友链 / 网站导航） ─────────── */

/** 分组区块：标题 + 元数据 + 条目卡片 */
function groupSectionHtml(m, groupId, title, items, meta) {
    const actions =
        groupId === ""
            ? ""
            : `<button class="btn btn-sm mini" data-gcreate="${esc(groupId)}">＋ 新建条目</button>
      <button class="btn btn-sm mini" data-gedit="${esc(groupId)}">编辑分组</button>
      ${meta ? `<button class="btn btn-sm btn-danger mini" data-gdel="${esc(groupId)}">删除分组</button>` : ""}`;
    const desc = meta?.fields?.description
        ? `<div class="pc-desc" style="margin:2px 0 0;">${esc(meta.fields.description)}</div>`
        : "";
    const cards = items.length
        ? renderModuleCards(m, items)
        : `<div class="empty-hint">该分组下暂无内容</div>`;
    return `<div class="panel-head-row" style="margin-top:16px;align-items:flex-start;">
      <div>
        <h3 class="panel-title" style="font-size:17px;">📁 ${esc(title)}<span class="p-meta">${items.length} 项</span></h3>
        ${desc}
      </div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;">${actions}</div>
    </div>
    ${cards}`;
}

/** 分组模块列表：按后台分组顺序渲染，根目录条目归入「未分组」 */
function renderGroupedSections(m, data, groups) {
    const byGroup = new Map();
    for (const it of data) {
        const g = it.group ?? "";
        if (!byGroup.has(g)) byGroup.set(g, []);
        byGroup.get(g).push(it);
    }
    const known = new Set(groups.map((g) => g.id));
    const orphans = [...byGroup.keys()].filter((g) => g !== "" && !known.has(g));
    let html = `<div class="panel-head-row">
    <h3 class="panel-title" style="font-size:18px;">分组（${groups.length} 个）</h3>
    <button class="btn btn-sm btn-info" data-gnew>＋ 新建分组</button>
  </div>`;
    if (!groups.length && !data.length) {
        html += `<div class="empty-hint">还没有分组 ~ 点击右上角「＋ 新建分组」创建第一个分类</div>`;
    }
    for (const g of groups) {
        html += groupSectionHtml(m, g.id, g.name || g.id, byGroup.get(g.id) || [], g);
    }
    for (const gid of orphans) html += groupSectionHtml(m, gid, gid, byGroup.get(gid) || [], null);
    if (byGroup.has("")) html += groupSectionHtml(m, "", "未分组", byGroup.get("") || [], null);
    return html;
}

/** 分组的字段表单（新建 / 编辑共用） */
function groupFormRows(fields, values) {
    return fields
        .map((f) => {
            const v = values ? values[f.key] : undefined;
            const initial = v === undefined && f.defaultValue !== undefined ? f.defaultValue : v;
            const req = f.required ? `<span class="req">*</span>` : "";
            const help = f.help ? `<span class="help">${esc(f.help)}</span>` : "";
            return `<div class="form-row"><div class="row-head"><label>${esc(f.label)}${req}</label>${help}</div>
        ${fieldControlHtml(f, initial)}</div>`;
        })
        .join("");
}

/** 收集弹窗内的字段（分组表单专用） */
function collectModalFields(root) {
    const data = {};
    root.querySelectorAll("[data-fkey]").forEach((el) => {
        if (el.type === "checkbox") data[el.dataset.fkey] = el.checked;
        else if (el.type === "number") data[el.dataset.fkey] = el.value === "" ? null : Number(el.value);
        else data[el.dataset.fkey] = el.value;
    });
    return data;
}

/** 新建 / 编辑分组（group=null 表示新建） */
async function openGroupForm(group) {
    const m = state.module;
    const def = m.groupMeta;
    if (!def) return;
    const isNew = !group;
    const values = isNew ? {} : group.fields || {};
    openModal(
        isNew ? `新建分组 · ${m.name}` : `编辑分组 · ${group.name || group.id}`,
        `<form id="group-form" class="form">${groupFormRows(def.fields, values)}</form>`,
        `<button class="btn btn-sm" data-close>取消</button>
     <button class="btn btn-sm btn-primary" data-save>💾 保存</button>`,
    );
    $("#modal-foot [data-close]").onclick = closeModal;
    $("#modal-foot [data-save]").onclick = async () => {
        const form = $("#group-form");
        const data = collectModalFields(form);
        try {
            if (isNew) {
                await api(`/api/content/${m.id}/groups`, {method: "POST", body: {data}});
                toast("分组已创建", "ok");
            } else {
                await api(`/api/content/${m.id}/groups/${encId(group.id)}`, {method: "PUT", body: {data}});
                toast("分组已保存", "ok");
            }
            closeModal();
            await renderModuleList();
        } catch (err) {
            toast(err.message, "err");
        }
    };
}

function deleteGroup(group) {
    confirmModal(
        "删除分组确认",
        `确定删除分组「${esc(group.name || group.id)}」吗？<br>仅可删除空分组，分组元数据会先备份。`,
        async () => {
            try {
                await api(`/api/content/${state.module.id}/groups/${encId(group.id)}`, {method: "DELETE"});
                toast("分组已删除", "ok");
                await renderModuleList();
            } catch (err) {
                toast(err.message, "err");
            }
        },
    );
}

/** 绑定分组区块的操作按钮（需在拉取分组后调用） */
function bindGroupSections(panel) {
    const groups = state.groupCache || [];
    panel.querySelectorAll("[data-gnew]").forEach((b) => (b.onclick = () => openGroupForm(null)));
    panel.querySelectorAll("[data-gcreate]").forEach((b) => (b.onclick = () => openCreate(b.dataset.gcreate)));
    panel.querySelectorAll("[data-gedit]").forEach((b) => {
        const g = groups.find((x) => x.id === b.dataset.gedit);
        b.onclick = () => (g ? openGroupForm(g) : toast("分组不存在，请刷新", "err"));
    });
    panel.querySelectorAll("[data-gdel]").forEach((b) => {
        const g = groups.find((x) => x.id === b.dataset.gdel);
        b.onclick = () => (g ? deleteGroup(g) : toast("分组不存在，请刷新", "err"));
    });
}

/* ─────────── 内容管理：模块专属卡片陈列 ─────────── */

/** 随机封面 API 列表（与 src/config/coverImageConfig.ts 保持一致），无图条目封面兜底 */
const RANDOM_COVER_APIS = [
    "https://t.alcy.cc/pc",
    "https://www.dmoe.cc/random.php",
    "https://uapis.cn/api/v1/random/image?category=acg&type=pc",
    "https://t.alcy.cc/fj",
];

/** 状态文本映射（页面显示文字，md 文件仍存 1~5 数字） */
const CARD_STATUS_TEXT = {
    movies: {1: "想看", 2: "看过", 3: "在看", 4: "搁置", 5: "抛弃"},
    games: {1: "想玩", 2: "玩过", 3: "在玩", 4: "搁置", 5: "抛弃"},
    books: {1: "想读", 2: "读过", 3: "在读", 4: "搁置", 5: "抛弃"},
};

/** 更新日志类型文本 */
const CHANGELOG_TYPE_TEXT = {
    feature: "新增功能",
    improvement: "优化改进",
    fix: "问题修复",
    removal: "功能移除",
};

/** 影视子分类文本 */
const MOVIE_SUBCATEGORY_TEXT = {
    movie: "电影",
    tv: "电视剧",
    anime: "动漫",
    documentary: "纪录片",
};

/** 条目封面 URL：无图 / image="api" 返回空（由 coverHtml 用随机封面 API 兜底） */
function itemCover(m, it) {
    const f = it.fields || {};
    if (m.id === "gallery") return Array.isArray(f.images) && f.images[0] ? f.images[0] : "";
    if (m.id === "friends") return typeof f.imgurl === "string" ? f.imgurl : "";
    const img = f.image;
    if (typeof img === "string" && img.trim() && img.trim() !== "api") return img.trim();
    return "";
}

/** 封面容器：有图显示图；无图或加载失败时露出模块专属 emoji 占位 */
function coverHtml(m, it, cls) {
    const src = itemCover(m, it) || RANDOM_COVER_APIS[0];
    return `<div class="cover ${cls}"><img src="${esc(src)}" alt="" loading="lazy" onerror="this.remove()"></div>`;
}

/** 卡片通用操作按钮（单文件模块不提供删除） */
function cardActions(it) {
    const canDelete = !(state.module && state.module.isSingleFile);
    return `<div class="card-actions">
    <button class="btn btn-sm mini" data-preview="${esc(it.id)}">预览</button>
    <button class="btn btn-sm btn-info" data-edit="${esc(it.id)}">编辑</button>
    ${canDelete ? `<button class="btn btn-sm btn-danger" data-del="${esc(it.id)}">删除</button>` : ""}
  </div>`;
}

function renderModuleCards(m, data) {
    switch (m.id) {
        case "posts":
            return renderPostCards(data);
        case "gallery":
            return renderGalleryCards(data);
        case "books":
            return renderBookCards(data);
        case "games":
            return renderGameCards(data);
        case "movies":
            return renderMovieCards(data);
        case "friends":
            return renderFriendCards(data);
        case "plans":
            return renderPlanCards(data);
        case "travel":
            return renderTravelCards(data);
        case "website":
            return renderWebsiteCards(data);
        case "changelog":
            return renderChangelogCards(data);
        case "about":
            return renderAboutCard(data);
        default:
            return renderFallbackList(data);
    }
}

/** 文章：横版信纸卡片，置顶/加密/草稿徽章（顺序由后台统一排序） */
function renderPostCards(data) {
    return `<div class="mod-grid post-grid">${data
        .map((it) => {
            const f = it.fields || {};
            const badges = [];
            if (f.pinned) badges.push(`<span class="tag tag-pin">📌 置顶</span>`);
            if (f.password && String(f.password).trim() !== "") badges.push(`<span class="tag tag-lock">🔒 加密</span>`);
            if (f.draft) badges.push(`<span class="tag tag-draft">🕸 草稿</span>`);
            const meta = [f.published ? `📅 ${esc(String(f.published))}` : ""].filter(Boolean);
            return `<div class="post-card" data-open="${esc(it.id)}">
        ${coverHtml({id: "posts"}, it, "cover-post")}
        <div class="pc-body">
          <div class="pc-title">${esc(it.title)}${it.error ? `<span class="badge">⚠</span>` : ""}</div>
          <div class="pc-meta">${meta.join(" · ")}${f.category ? ` · <span class="tag tag-cat">${esc(f.category)}</span>` : ""}</div>
          ${f.description ? `<div class="pc-desc">${esc(f.description)}</div>` : ""}
          ${badges.length ? `<div class="pc-badges">${badges.join("")}</div>` : ""}
        </div>
        ${cardActions(it)}
      </div>`;
        })
        .join("")}</div>`;
}

/** 相册：黑框相纸卡片 */
function renderGalleryCards(data) {
    return `<div class="mod-grid gallery-grid">${data
        .map((it) => {
            const f = it.fields || {};
            const meta = [`${Array.isArray(f.images) ? f.images.length : 0} 张图`];
            if (f.date) meta.push(`📅 ${esc(String(f.date))}`);
            if (f.location) meta.push(`📍 ${esc(f.location)}`);
            return `<div class="gallery-card" data-open="${esc(it.id)}">
        ${coverHtml({id: "gallery"}, it, "cover-sq")}
        <div class="gc-name">${esc(it.title)}${f.password ? ` <span class="tag tag-lock">🔒</span>` : ""}</div>
        <div class="gc-meta">${meta.join(" · ")}</div>
        ${cardActions(it)}
      </div>`;
        })
        .join("")}</div>`;
}

/** 书架：书本竖版卡片，书脊压边 */
function renderBookCards(data) {
    const sm = CARD_STATUS_TEXT.books;
    return `<div class="mod-grid book-grid">${data
        .map((it) => {
            const f = it.fields || {};
            const meta = [];
            if (f.status !== undefined && f.status !== null && sm[f.status]) meta.push(`<span class="card-badge">${sm[f.status]}</span>`);
            if (f.score !== undefined && f.score !== null && f.score !== "") meta.push(`⭐ ${esc(f.score)}`);
            return `<div class="book-card" data-open="${esc(it.id)}">
        ${coverHtml({id: "books"}, it, "cover-book")}
        <div class="bc-title">${esc(it.title)}${it.error ? `<span class="badge">⚠</span>` : ""}</div>
        <div class="bc-meta">${meta.join(" · ")}</div>
        ${cardActions(it)}
      </div>`;
        })
        .join("")}</div>`;
}

/** 游戏：复古卡带风格 */
function renderGameCards(data) {
    const sm = CARD_STATUS_TEXT.games;
    return `<div class="mod-grid game-grid">${data
        .map((it) => {
            const f = it.fields || {};
            const meta = [];
            if (f.status !== undefined && f.status !== null && sm[f.status]) meta.push(`<span class="card-badge">${sm[f.status]}</span>`);
            if (f.score !== undefined && f.score !== null && f.score !== "") meta.push(`⭐ ${esc(f.score)}`);
            return `<div class="game-card" data-open="${esc(it.id)}">
        ${coverHtml({id: "games"}, it, "cover-sq")}
        <div class="gmc-title">${esc(it.title)}${it.error ? `<span class="badge">⚠</span>` : ""}</div>
        <div class="gmc-meta">${meta.join(" · ")}</div>
        ${cardActions(it)}
      </div>`;
        })
        .join("")}</div>`;
}

/** 影视：胶片海报风格，顶部显示子分类 */
function renderMovieCards(data) {
    const sm = CARD_STATUS_TEXT.movies;
    return `<div class="mod-grid movie-grid">${data
        .map((it) => {
            const f = it.fields || {};
            const meta = [];
            if (f.status !== undefined && f.status !== null && sm[f.status]) meta.push(`<span class="card-badge">${sm[f.status]}</span>`);
            if (f.score !== undefined && f.score !== null && f.score !== "") meta.push(`⭐ ${esc(f.score)}`);
            return `<div class="movie-card" data-open="${esc(it.id)}">
        <div class="mvc-type">${f.subcategory ? esc(MOVIE_SUBCATEGORY_TEXT[f.subcategory] || f.subcategory) : "影视"}</div>
        ${coverHtml({id: "movies"}, it, "cover-sq")}
        <div class="mvc-title">${esc(it.title)}${it.error ? `<span class="badge">⚠</span>` : ""}</div>
        <div class="mvc-meta">${meta.join(" · ")}</div>
        ${cardActions(it)}
      </div>`;
        })
        .join("")}</div>`;
}

/** 友链：名片风格，圆形头像（排序由后台按权重/名称统一处理） */
function renderFriendCards(data) {
    return `<div class="mod-grid friend-grid">${data
        .map((it) => {
            const f = it.fields || {};
            const enabled = f.enabled !== false;
            const avatar = itemCover({id: "friends"}, it);
            return `<div class="friend-card" data-open="${esc(it.id)}">
        <div class="fc-avatar">${avatar ? `<img src="${esc(avatar)}" alt="" loading="lazy" onerror="this.remove()">` : ""}</div>
        <div class="fc-name">${esc(it.title)}${it.error ? `<span class="badge">⚠</span>` : ""}</div>
        <div class="fc-desc">${f.desc ? esc(f.desc) : "（暂无简介）"}</div>
        <div class="fc-meta">${enabled ? '<span class="card-badge ok">✅ 启用</span>' : '<span class="card-badge off">⏸ 停用</span>'}${f.weight !== undefined ? ` · 权重 ${esc(f.weight)}` : ""}</div>
        ${cardActions(it)}
      </div>`;
        })
        .join("")}</div>`;
}

/** 规划：胶带便签纸卡片 */
function renderPlanCards(data) {
    return `<div class="mod-grid plan-grid">${data
        .map((it) => {
            const f = it.fields || {};
            return `<div class="plan-card" data-open="${esc(it.id)}">
        <div class="plc-icon">${f.cover ? `<img src="${esc(f.cover)}" alt="" loading="lazy" onerror="this.remove()">` : "📋"}</div>
        <div class="plc-name">${esc(it.title)}${it.error ? `<span class="badge">⚠</span>` : ""}</div>
        ${f.description ? `<div class="plc-desc">${esc(f.description)}</div>` : ""}
        <div class="plc-meta">${f.time ? `🕐 ${esc(f.time)}` : ""}${f.updated ? ` · 更新 ${esc(f.updated)}` : ""}</div>
        ${cardActions(it)}
      </div>`;
        })
        .join("")}</div>`;
}

/** 足迹：旅行明信片风格，邮戳元素 */
function renderTravelCards(data) {
    return `<div class="mod-grid travel-grid">${data
        .map((it) => {
            const f = it.fields || {};
            return `<div class="travel-card" data-open="${esc(it.id)}">
        <div class="tvc-stamp">✈</div>
        <div class="tvc-place">${esc(it.title)}${it.error ? `<span class="badge">⚠</span>` : ""}</div>
        <div class="tvc-loc">📍 ${f.province ? esc(f.province) : "—"}${f.city ? ` · ${esc(f.city)}` : ""}</div>
        <div class="tvc-meta">${f.visitCount !== undefined ? `到访 ${esc(f.visitCount)} 次` : ""}${f.date ? ` · 📅 ${esc(String(f.date))}` : ""}</div>
        ${cardActions(it)}
      </div>`;
        })
        .join("")}</div>`;
}

/** 网站导航：浏览器书签卡片 */
function renderWebsiteCards(data) {
    return `<div class="mod-grid site-grid">${data
        .map((it) => {
            const f = it.fields || {};
            // icon 字段：填 http(s) 图片链接时直接渲染图片；否则显示首字符（material-symbols 图标名后台渲染不出）
            const iconRaw = f.icon ? String(f.icon).trim() : "";
            const iconUrl = /^https?:\/\//i.test(iconRaw) ? iconRaw : "";
            const iconTxt = iconUrl ? "" : (iconRaw && !iconRaw.includes(":") && iconRaw.length <= 4 ? iconRaw : (it.title ? it.title[0] : "🔗"));
            return `<div class="site-card" data-open="${esc(it.id)}">
        <div class="wc-top"><div class="wc-icon">${iconUrl ? `<img src="${esc(iconUrl)}" alt="" loading="lazy" onerror="this.remove()">` : esc(iconTxt)}</div>${f.featured ? `<span class="tag tag-pin">★ 推荐</span>` : ""}</div>
        <div class="wc-name">${esc(it.title)}${it.error ? `<span class="badge">⚠</span>` : ""}</div>
        ${f.description ? `<div class="wc-desc">${esc(f.description)}</div>` : ""}
        <div class="wc-meta">${f.url ? `<a href="${esc(f.url)}" target="_blank" rel="noopener" onclick="event.stopPropagation()">${esc(f.url.replace(/^https?:\/\//, ""))}</a>` : ""}${f.order !== undefined ? ` · 排序 ${esc(f.order)}` : ""}</div>
        ${cardActions(it)}
      </div>`;
        })
        .join("")}</div>`;
}

/** 更新日志：版本时间线卡片 */
function renderChangelogCards(data) {
    return `<div class="mod-grid changelog-grid">${data
        .map((it) => {
            const f = it.fields || {};
            return `<div class="changelog-card" data-open="${esc(it.id)}">
        <div class="clc-version">${esc(it.title)}</div>
        ${f.type && CHANGELOG_TYPE_TEXT[f.type] ? `<span class="clc-type">${CHANGELOG_TYPE_TEXT[f.type]}</span>` : ""}
        ${f.description ? `<div class="clc-desc">${esc(f.description)}</div>` : ""}
        <div class="clc-meta">${f.date ? `📅 ${esc(String(f.date))}` : ""}${f.time ? ` ${esc(f.time)}` : ""}</div>
        ${cardActions(it)}
      </div>`;
        })
        .join("")}</div>`;
}

/** 关于我：单文件专属大卡片 */
function renderAboutCard(data) {
    const it = data[0];
    return `<div class="about-card" data-open="${it ? esc(it.id) : ""}">
    <div class="ac-icon">👋</div>
    <div class="ac-title">关于我</div>
    <div class="ac-desc">页面内容为自由 Markdown，无 Frontmatter 字段，直接编辑正文即可。</div>
    <div class="card-actions">
      <button class="btn btn-sm btn-info" data-edit="${it ? esc(it.id) : ""}">✏️ 编辑内容</button>
    </div>
  </div>`;
}

/** 回退：通用文字列表 */
function renderFallbackList(data) {
    const canDelete = !(state.module && state.module.isSingleFile);
    return `<div class="list-card">
    <div class="list-head"><span>标题</span><span>文件名</span><span>操作</span></div>
    ${data
        .map(
            (it) => `<div class="list-item">
        <div class="li-main" data-open="${esc(it.id)}">
          <div class="li-title">${esc(it.title)}${it.error ? `<span class="badge">⚠ 解析异常</span>` : ""}</div>
        </div>
        <div class="li-file">${esc(it.filename)}</div>
        <div class="li-actions">
          <button class="btn btn-sm mini" data-preview="${esc(it.id)}">预览</button>
          <button class="btn btn-sm btn-info" data-edit="${esc(it.id)}">编辑</button>
          ${canDelete ? `<button class="btn btn-sm btn-danger" data-del="${esc(it.id)}">删除</button>` : ""}
        </div>
      </div>`,
        )
        .join("")}</div>`;
}

function bindCardGrid(panel) {
    panel.querySelectorAll("[data-open]").forEach((el) =>
        (el.onclick = (e) => {
            if (e.target.closest("button, a")) return;
            openEdit(el.dataset.open);
        }),
    );
    panel.querySelectorAll("[data-preview]").forEach((el) =>
        (el.onclick = (e) => {
            e.stopPropagation();
            window.open(previewUrl(el.dataset.preview), "_blank");
        }),
    );
    panel.querySelectorAll("[data-edit]").forEach((el) => (el.onclick = (e) => {
        e.stopPropagation();
        openEdit(el.dataset.edit);
    }));
    panel.querySelectorAll("[data-del]").forEach((el) => (el.onclick = (e) => {
        e.stopPropagation();
        deleteItem(el.dataset.del);
    }));
}

/* ─────────── 内容管理：表单 ─────────── */
/** 聚合页模块：条目没有独立页面，预览直接打开栏目首页 */
const AGGREGATE_MODULES = new Set(["moments", "plans", "friends", "website", "about", "specFriends", "guestbook"]);

/** 博客预览 URL：聚合页模块直接打开栏目页；目录型拼接条目 slug（统一以 / 结尾）；笔记带笔记本 ID */
function previewUrl(itemId, nbId) {
    const base = state.blogBase || "http://localhost:4321";
    if (nbId) {
        const noteSlug = encodeURIComponent(String(itemId).replace(/\.md$/i, ""));
        return `${base}/notebooks/${encodeURIComponent(nbId)}/${noteSlug}/`;
    }
    const m = state.module;
    const prefix = m?.urlPrefix || "/";
    if (m && (m.isSingleFile || AGGREGATE_MODULES.has(m.id))) {
        return `${base}${prefix}`;
    }
    const itemSlug = encodeURIComponent(String(itemId).replace(/\.(md|mdx)$/i, ""));
    if (prefix.endsWith("/")) {
        return `${base}${prefix}${itemSlug}/`;
    }
    // 无尾斜杠的单页型前缀：补一个 / 保证可访问
    return `${base}${prefix}/`;
}

/** 当天日期（YYYY-MM-DD，本地时区），用于新建内容时日期字段的默认值 */
function todayStr() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 当前时间（YYYY-MM-DD HH:mm:ss），作为 datetime 字段新建默认值 */
function nowDateTimeStr() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, "0");
    return `${todayStr()} ${p(d.getHours())}:${p(d.getMinutes())}:00`;
}

function fieldControlHtml(field, value, opts = {}) {
    const v = value === undefined || value === null ? "" : value;
    if (field.enum && field.enum.length) {
        const optsHtml = field.enum
            .map((o) => `<option value="${esc(o.value)}" ${String(o.value) === String(v) ? "selected" : ""}>${esc(o.label)}</option>`)
            .join("");
        return `<select data-fkey="${esc(field.key)}">${optsHtml}</select>`;
    }
    switch (field.type) {
        case "number":
            return `<input type="number" step="any" data-fkey="${esc(field.key)}" value="${esc(v)}">`;
        case "positiveInt":
            return `<input type="number" min="1" step="1" data-fkey="${esc(field.key)}" value="${esc(v)}">`;
        case "boolean":
            return `<label style="display:flex;align-items:center;gap:10px;"><input type="checkbox" data-fkey="${esc(field.key)}" ${v === true ? "checked" : ""}> ${v === true ? "是" : "否"}</label>`;
        case "date":
            return `<input type="date" data-fkey="${esc(field.key)}" value="${esc(v)}">`;
        case "time":
            return `<input type="time" data-fkey="${esc(field.key)}" value="${esc(v)}">`;
        case "datetime":
            // 存储格式为「YYYY-MM-DD HH:mm:ss」，datetime-local 需要 T 分隔且支持秒
            {
                const raw = String(v ?? "").trim();
                const iso = /^\d{4}-\d{2}-\d{2}$/.test(raw)
                    ? `${raw}T00:00:00`
                    : raw.replace(" ", "T");
                return `<input type="datetime-local" step="1" data-fkey="${esc(field.key)}" value="${esc(iso)}">`;
            }
        case "textarea":
            return `<textarea class="field-textarea" rows="4" data-fkey="${esc(field.key)}">${esc(v)}</textarea>`;
        case "stringArray":
        case "urlArray":
            return arrayEditorHtml(field.key, Array.isArray(v) ? v : [], field.type === "urlArray");
        case "url":
        case "string":
        default:
            return `<input type="text" data-fkey="${esc(field.key)}" value="${esc(v)}">`;
    }
}

function arrayEditorHtml(key, items, isUrl) {
    const rows = items
        .map(
            (it, i) => `<div class="array-row">
        ${isUrl && /^https?:\/\//i.test(it) ? `<img class="arr-thumb" src="${esc(it)}" alt="" loading="lazy" onerror="this.remove()">` : ""}
        <input type="text" data-arrkey="${esc(key)}" data-arri="${i}" value="${esc(it)}" placeholder="${isUrl ? "http(s)://..." : "文本项"}">
        <button type="button" class="btn btn-sm btn-danger mini" data-arr-del="${i}" data-arrkey2="${esc(key)}">✕</button>
        <button type="button" class="btn btn-sm mini" data-arr-up="${i}" data-arrkey2="${esc(key)}">↑</button>
        <button type="button" class="btn btn-sm mini" data-arr-down="${i}" data-arrkey2="${esc(key)}">↓</button>
      </div>`,
        )
        .join("");
    return `<div class="array-editor" data-arr-root="${esc(key)}" data-is-url="${isUrl ? "1" : "0"}">
    ${rows || `<div class="array-hint">（空数组）</div>`}
    <button type="button" class="btn btn-sm btn-info array-add" data-arr-add="${esc(key)}">＋ 添加一项</button>
  </div>`;
}

function renderContentForm(detail, isNew, extraHtml = "") {
    const m = state.module;
    const rows = (m.fields || [])
        .map((f) => {
            if (f.hidden) return "";
            const v = detail ? detail.fields[f.key] : undefined;
            if (f.fixed !== undefined && !isNew && f.fixed === v) {
                return `<div class="form-row"><div class="row-head"><label>${esc(f.label)}</label></div>
          <div class="readonly-row"><span class="fixed-val">${esc(v)}</span><span class="fixed-tag">固定值</span></div></div>`;
            }
            const req = f.required ? `<span class="req">*</span>` : "";
            const help = f.help ? `<span class="help">${esc(f.help)}</span>` : "";
            let initialValue = v;
            if (isNew) {
                if (f.defaultValue !== undefined) {
                    initialValue = f.defaultValue;
                } else if (f.type === "date" && !v) {
                    // 新建时日期字段默认填入当天，避免浏览器显示 yyyy/mm/日 占位符
                    initialValue = todayStr();
                } else if (f.type === "datetime" && !v) {
                    initialValue = nowDateTimeStr();
                }
            }
            let control = fieldControlHtml(f, initialValue);
            if (f.media && typeof initialValue === "string" && initialValue.trim()) {
                control += mediaPreviewHtml(initialValue.trim());
            }
            return `<div class="form-row" data-field-row="${esc(f.key)}">
        <div class="row-head"><label>${esc(f.label)}${req}</label>${help}</div>
        ${control}
      </div>`;
        })
        .join("");

    let bodyEditor = "";
    if (m.hasBody) {
        const bodyVal = detail ? detail.body : "";
        bodyEditor = `<div class="form-row">
      <div class="row-head"><label>${m.noFrontmatter ? "正文" : "正文（Markdown）"}</label>
      <span class="help">${m.noFrontmatter ? "本模块无 frontmatter，全部内容即正文" : "保存时 YAML 引号风格原样保留"}</span></div>
      <textarea class="body-editor" data-body>${esc(bodyVal)}</textarea>
    </div>`;
    }

    let unknownTip = "";
    if (detail && detail.unknownKeys && detail.unknownKeys.length) {
        unknownTip = `<div class="unknown-tip">⚠ 文件包含未定义字段（只读，不会被修改）：${detail.unknownKeys.map((k) => `<code>${esc(k)}</code>`).join("")}</div>`;
    }
    let errTip = "";
    if (detail && detail.error) {
        errTip = `<div class="error-tip">⚠ ${esc(detail.error)} — 文件解析失败，保存将按模板重建 frontmatter</div>`;
    }

    return `<form class="form" id="content-form">
    ${errTip}${unknownTip}${extraHtml}${rows}${bodyEditor}
    <div class="form-foot">
      <button type="submit" class="btn btn-primary">💾 保存</button>
      <button type="button" class="btn" data-cancel>返回列表</button>
      ${!isNew && detail ? `<button type="button" class="btn btn-info" data-preview-current>🔗 预览</button>` : ""}
    </div>
  </form>`;
}

function bindArrayEditor(formEl) {
    formEl.querySelectorAll("[data-arr-add]").forEach((b) =>
        (b.onclick = () => {
            const key = b.dataset.arrAdd;
            const root = formEl.querySelector(`[data-arr-root="${CSS.escape(key)}"]`);
            const n = root.querySelectorAll(".array-row").length;
            const isUrl = root.dataset.isUrl === "1";
            const row = document.createElement("div");
            row.className = "array-row";
            row.innerHTML = `${isUrl ? `<img class="arr-thumb" alt="" hidden>` : ""}<input type="text" data-arrkey="${esc(key)}" data-arri="${n}" placeholder="${isUrl ? "http(s)://..." : "文本项"}">
        <button type="button" class="btn btn-sm btn-danger mini" data-arr-del="${n}" data-arrkey2="${esc(key)}">✕</button>
        <button type="button" class="btn btn-sm mini" data-arr-up="${n}" data-arrkey2="${esc(key)}">↑</button>
        <button type="button" class="btn btn-sm mini" data-arr-down="${n}" data-arrkey2="${esc(key)}">↓</button>`;
            root.insertBefore(row, root.querySelector(".array-add"));
            bindArrayEditor(formEl);
            row.querySelector("input").focus();
        }),
    );
    // url 数组：输入 URL 时实时预览缩略图（赋值 oninput 避免重复绑定）
    formEl.querySelectorAll('[data-arr-root][data-is-url="1"]').forEach((root) => {
        root.querySelectorAll(".array-row").forEach((row) => {
            const inp = row.querySelector("input");
            inp.oninput = () => {
                let thumb = row.querySelector(".arr-thumb");
                const v = inp.value.trim();
                if (/^https?:\/\//i.test(v)) {
                    if (!thumb) {
                        thumb = document.createElement("img");
                        thumb.className = "arr-thumb";
                        thumb.alt = "";
                        thumb.loading = "lazy";
                        row.insertBefore(thumb, inp);
                    }
                    thumb.hidden = false;
                    thumb.src = v;
                    thumb.onerror = () => {
                        thumb.hidden = true;
                    };
                } else if (thumb) {
                    thumb.hidden = true;
                }
            };
        });
    });
    formEl.querySelectorAll("[data-arr-del]").forEach((b) =>
        (b.onclick = () => {
            const key = b.dataset.arrkey2;
            const root = formEl.querySelector(`[data-arr-root="${CSS.escape(key)}"]`);
            root.querySelectorAll(".array-row")[Number(b.dataset.arrDel)]?.remove();
            reindexArray(root);
        }),
    );
    formEl.querySelectorAll("[data-arr-up]").forEach((b) =>
        (b.onclick = () => {
            const key = b.dataset.arrkey2;
            const root = formEl.querySelector(`[data-arr-root="${CSS.escape(key)}"]`);
            const rows = [...root.querySelectorAll(".array-row")];
            const i = Number(b.dataset.arrUp);
            if (i > 0 && rows[i]) {
                root.insertBefore(rows[i], rows[i - 1]);
                reindexArray(root);
            }
        }),
    );
    formEl.querySelectorAll("[data-arr-down]").forEach((b) =>
        (b.onclick = () => {
            const key = b.dataset.arrkey2;
            const root = formEl.querySelector(`[data-arr-root="${CSS.escape(key)}"]`);
            const rows = [...root.querySelectorAll(".array-row")];
            const i = Number(b.dataset.arrDown);
            if (i < rows.length - 1 && rows[i]) {
                root.insertBefore(rows[i + 1], rows[i]);
                reindexArray(root);
            }
        }),
    );
}

function reindexArray(root) {
    root.querySelectorAll(".array-row").forEach((row, i) => {
        row.querySelector("input").dataset.arri = String(i);
        const [del, up, down] = row.querySelectorAll("button");
        del.dataset.arrDel = String(i);
        up.dataset.arrUp = String(i);
        down.dataset.arrDown = String(i);
    });
    bindArrayEditor(root.closest("form"));
}

function collectFormData(formEl) {
    const data = {};
    formEl.querySelectorAll("[data-fkey]").forEach((el) => {
        const fd = (state.module?.fields || []).find((f) => f.key === el.dataset.fkey);
        if (el.type === "checkbox") data[el.dataset.fkey] = el.checked;
        else if (el.type === "number") data[el.dataset.fkey] = el.value === "" ? "" : Number(el.value);
        else {
            // 枚举下拉：选项值全为数字时（如 status 1~5）写回数字，而不是字符串
            const numEnum =
                fd?.enum && fd.enum.length && fd.enum.every((o) => typeof o.value === "number");
            let val = numEnum ? Number(el.value) : el.value;
            // datetime-local 值「YYYY-MM-DDTHH:mm[:ss]」→ 存储格式「YYYY-MM-DD HH:mm:ss」
            if (fd?.type === "datetime" && typeof val === "string" && val) {
                val = val.replace("T", " ").replace(/^(.{16})$/, "$1:00");
            }
            data[el.dataset.fkey] = val;
        }
    });
    const arrs = {};
    formEl.querySelectorAll("[data-arrkey]").forEach((el) => {
        const k = el.dataset.arrkey;
        (arrs[k] ??= [])[Number(el.dataset.arri)] = el.value;
    });
    for (const [k, arr] of Object.entries(arrs)) {
        const fd = (state.module?.fields || []).find((f) => f.key === k);
        data[k] = arr
            .filter((v) => v !== undefined && String(v).trim() !== "")
            .map((v) => (fd && (fd.type === "number" || fd.type === "positiveInt") ? Number(v) : v));
    }
    const bodyEl = formEl.querySelector("[data-body]");
    return {data, body: bodyEl ? bodyEl.value : undefined};
}

async function openCreate(group = "") {
    const m = state.module;
    setPanelTitle(`${m.name} · 新建`);
    let groups = [];
    if (m.grouped) {
        groups = await api(`/api/content/${m.id}/groups`);
    }
    const groupRow = m.grouped
        ? `<div class="form-row">
      <div class="row-head"><label>所属分组</label><span class="help">分组对应博客中的分类目录，新建后不可在编辑页直接移动</span></div>
      <select id="new-group" data-fkey="__group">
        <option value=""${group === "" ? " selected" : ""}>（未分组 / 根目录）</option>
        ${groups
            .map((g) => `<option value="${esc(g.id)}"${g.id === group ? " selected" : ""}>${esc(g.name || g.id)}</option>`)
            .join("")}
      </select>
    </div>`
        : "";
    const panel = $("#content-panel");
    panel.innerHTML = renderContentForm(null, true, groupRow);
    const form = $("#content-form");
    bindArrayEditor(form);
    form.querySelector("[data-cancel]").onclick = renderModuleList;
    form.onsubmit = async (e) => {
        e.preventDefault();
        const {data, body} = collectFormData(form);
        delete data.__group;
        const payload = {data, body};
        if (m.grouped) payload.group = form.querySelector("#new-group")?.value ?? "";
        try {
            const r = await api(`/api/content/${m.id}`, {method: "POST", body: payload});
            toast(`已创建 ${r.filename}`, "ok");
            await renderModuleList();
        } catch (err) {
            toast(err.message, "err");
        }
    };
}

async function openEdit(id) {
    try {
        const detail = await api(`/api/content/${state.module.id}/${encId(id)}`);
        setPanelTitle(`${state.module.name} · ${detail.filename}`);
        const panel = $("#content-panel");
        panel.innerHTML = renderContentForm(detail, false);
        const form = $("#content-form");
        bindArrayEditor(form);
        form.querySelector("[data-cancel]").onclick = renderModuleList;
        const previewBtn = form.querySelector("[data-preview-current]");
        if (previewBtn) previewBtn.onclick = () => window.open(previewUrl(id), "_blank");
        form.onsubmit = async (e) => {
            e.preventDefault();
            const {data, body} = collectFormData(form);
            try {
                await api(`/api/content/${state.module.id}/${encId(id)}`, {method: "PUT", body: {data, body}});
                toast("保存成功（YAML 引号风格已保留）", "ok");
                await renderModuleList();
            } catch (err) {
                toast(err.message, "err");
            }
        };
    } catch (err) {
        toast(err.message, "err");
    }
}

async function deleteItem(id) {
    const m = state.module;
    confirmModal("删除确认", `确定删除「${esc(id)}」吗？<br>删除前会自动备份，可在「备份与恢复」中还原。`, async () => {
        try {
            await api(`/api/content/${m.id}/${encId(id)}`, {method: "DELETE"});
            toast("已删除（已自动备份）", "ok");
            await renderModuleList();
        } catch (err) {
            toast(err.message, "err");
        }
    });
}

/* ─────────── 内容管理：备份与恢复 ─────────── */
async function openBackups() {
    try {
        const list = await api(`/api/content/${state.module.id}/backups`);
        const body = `<div style="display:flex;align-items:center;gap:10px;margin-bottom:12px;">
        <button class="btn btn-sm btn-info" id="backup-now">立即备份</button>
        <span style="font-size:12.5px;color:#9a7a52;">新建不备份，更新/删除时自动备份；同一文件最多保留 5 份</span>
      </div>${
            list.length
                ? `<div class="backup-list">${list
                    .map(
                        (b) => `<div class="backup-item">
          <div>
            <div class="bi-name">${esc(b.name)}${b.isDirSnapshot ? `<span class="tag tag-dir">目录快照</span>` : `<span class="tag tag-file">文件</span>`}</div>
            <div class="bi-meta">${esc(b.time)} · ${fmtSize(b.size)}</div>
          </div>
          <div class="bi-actions">
            <button class="btn btn-sm btn-info" data-restore="${esc(b.name)}">恢复</button>
            <button class="btn btn-sm btn-danger" data-del-backup="${esc(b.name)}">删除</button>
          </div>
        </div>`,
                    )
                    .join("")}</div>
       <p style="font-size:12.5px;color:#9a7a52;margin-top:10px;">恢复会覆盖同名源文件，操作前建议先自行备份。</p>`
                : `<div class="empty-hint">暂无备份，点击上方「立即备份」创建第一份</div>`
        }`;
        openModal("备份与恢复", body);
        $("#modal-body #backup-now").onclick = async () => {
            try {
                await api(`/api/content/${state.module.id}/backups`, {method: "POST"});
                toast("备份已创建", "ok");
                await openBackups();
            } catch (err) {
                toast(err.message, "err");
            }
        };
        $$("#modal-body [data-restore]").forEach((b) =>
            (b.onclick = () => {
                confirmModal("恢复确认", `确定用备份「${b.dataset.restore}」覆盖恢复吗？`, async () => {
                    try {
                        await api(`/api/content/${state.module.id}/restore`, {
                            method: "POST",
                            body: {backupName: b.dataset.restore}
                        });
                        toast("恢复成功", "ok");
                        closeModal();
                        await renderModuleList();
                    } catch (err) {
                        toast(err.message, "err");
                    }
                });
            }),
        );
        $$("#modal-body [data-del-backup]").forEach((b) =>
            (b.onclick = () => {
                confirmModal("删除备份确认", `确定删除备份「${b.dataset.delBackup}」吗？<br>删除后不可恢复。`, async () => {
                    try {
                        await api(`/api/content/${state.module.id}/backups/${encodeURIComponent(b.dataset.delBackup)}`, {method: "DELETE"});
                        toast("备份已删除", "ok");
                        await openBackups();
                    } catch (err) {
                        toast(err.message, "err");
                    }
                });
            }),
        );
    } catch (err) {
        toast(err.message, "err");
    }
}

/* ─────────── 内容管理：notebooks 笔记本（两级） ─────────── */
function renderNotebooks(list) {
    if (!list.length) {
        return `<div class="empty-hint">还没有笔记本 ~ 点击右上角「＋ 新建」创建第一本</div>`;
    }
    return `<div class="notebook-grid">${list
        .map((nb) => {
            const f = nb.fields || {};
            const cover = f.cover || f.image || "";
            const tags = Array.isArray(f.tags) ? f.tags : [];
            return `<div class="note-card" data-nb="${esc(nb.id)}">
        ${cover ? `<img class="nc-cover" src="${esc(cover)}" alt="cover" loading="lazy" onerror="this.remove()">` : ""}
        <div class="nc-name">${esc(nb.name)}${nb.error ? `<span class="badge">⚠ ${esc(nb.error)}</span>` : ""}</div>
        ${f.title ? `<div class="nc-summary">${esc(f.title)}</div>` : ""}
        ${f.summary ? `<div class="nc-summary">${esc(f.summary)}</div>` : ""}
        ${tags.length ? `<div class="gc-meta">${tags.map((t) => `<span class="tag tag-cat">${esc(t)}</span>`).join(" ")}</div>` : ""}
        <div class="nc-meta">${nb.noteCount} 篇笔记${nb.latestDate ? ` · 最近 ${esc(nb.latestDate)}` : ""}
          <button class="btn btn-sm mini nc-preview" data-preview="${esc(nb.id)}">预览</button>
        </div>
      </div>`;
        })
        .join("")}</div>`;
}

function bindNotebookCards(panel) {
    panel.querySelectorAll("[data-nb]").forEach((el) => (el.onclick = () => openNotebook(el.dataset.nb)));
    // 笔记本卡片「预览」= 直接打开该笔记本首页（/notebooks/{id}）
    panel.querySelectorAll("[data-preview]").forEach((el) =>
        (el.onclick = (e) => {
            e.stopPropagation();
            const base = state.blogBase || "http://localhost:4321";
            window.open(`${base}/notebooks/${encodeURIComponent(el.dataset.preview)}/`, "_blank");
        }),
    );
}

async function openNotebook(id) {
    try {
        const nb = await api(`/api/content/notebooks/${encId(id)}`);
        state.nb = nb;
        setPanelTitle(`笔记本 · ${nb.name}`);
        const m = state.module;

        // 笔记本表单（_index.json）：元信息在 API 返回的 fields 中
        const nbRows = (m.fields || [])
            .map((f) => {
                const v = nb.fields ? nb.fields[f.key] : undefined;
                const req = f.required ? `<span class="req">*</span>` : "";
                const help = f.help ? `<span class="help">${esc(f.help)}</span>` : "";
                let control = fieldControlHtml(f, v);
                if (f.media && typeof v === "string" && v.trim()) control += mediaPreviewHtml(v.trim());
                return `<div class="form-row"><div class="row-head"><label>${esc(f.label)}${req}</label>${help}</div>${control}</div>`;
            })
            .join("");

        const errTip = nb.error ? `<div class="error-tip">⚠ ${esc(nb.error)}</div>` : "";
        const unknownTip =
            nb.unknownKeys && nb.unknownKeys.length
                ? `<div class="unknown-tip">⚠ _index.json 含未定义字段（只读）：${nb.unknownKeys.map((k) => `<code>${esc(k)}</code>`).join("")}</div>`
                : "";

        const notesRows = (nb.notes || [])
            .map(
                (n) => `<div class="list-item">
          <div class="li-main" data-note-open="${esc(n.id)}">
            <div class="li-title">${esc(n.title)}${n.error ? `<span class="badge">⚠ 解析异常</span>` : ""}</div>
          </div>
          <div class="li-file">${esc(n.filename)}${n.date ? ` · ${esc(n.date)}` : ""}</div>
          <div class="li-actions">
            <button class="btn btn-sm mini" data-preview="${esc(n.id)}" data-preview-nb="${esc(nb.id)}">预览</button>
            <button class="btn btn-sm btn-info" data-note-edit="${esc(n.id)}">编辑</button>
            <button class="btn btn-sm btn-danger" data-note-del="${esc(n.id)}">删除</button>
          </div>
        </div>`,
            )
            .join("");

        const panel = $("#content-panel");
        panel.innerHTML = `
      <div class="form" id="nb-form">
        ${errTip}${unknownTip}
        <div class="panel open" style="margin-bottom:18px;">
          <div class="panel-head" data-toggle><span class="p-title">📓 笔记本信息（_index.json）</span><span class="p-arrow">▶</span></div>
          <div class="panel-body">${nbRows || `<div class="empty-hint">无字段</div>`}
            <div class="form-foot">
              <button type="button" class="btn btn-primary" data-nb-save>💾 保存笔记本信息</button>
              <button type="button" class="btn btn-sm btn-info" data-nb-restore-note>♻ 恢复某篇笔记</button>
              <button type="button" class="btn btn-sm btn-danger" data-nb-del>删除整本</button>
            </div>
          </div>
        </div>
        <div class="panel-head-row">
          <h3 class="panel-title" style="font-size:19px;">📝 笔记列表（${nb.noteCount}篇笔记）</h3>
          <button class="btn btn-sm btn-primary" data-note-create>＋ 新建笔记</button>
        </div>
        <div class="list-card">${notesRows ? `<div class="list-head"><span>标题</span><span>文件名</span><span>操作</span></div>${notesRows}` : `<div class="empty-hint">这本笔记本还没有笔记</div>`}</div>
      </div>`;

        const nbForm = $("#nb-form");
        bindArrayEditor(nbForm);
        nbForm.querySelectorAll("[data-toggle]").forEach((h) =>
            (h.onclick = () => h.closest(".panel").classList.toggle("collapsed")),
        );
        nbForm.querySelector("[data-nb-save]").onclick = async () => {
            const {data} = collectFormData(nbForm);
            try {
                await api(`/api/content/notebooks/${encId(nb.id)}`, {method: "PUT", body: {data}});
                toast("笔记本信息已保存", "ok");
                await openNotebook(nb.id);
            } catch (err) {
                toast(err.message, "err");
            }
        };
        nbForm.querySelector("[data-nb-del]").onclick = () =>
            confirmModal("删除整本", `确定删除笔记本「${nb.name}」吗？<br>整目录会快照备份，可在「备份与恢复」中还原。`, async () => {
                try {
                    await api(`/api/content/notebooks/${encId(nb.id)}`, {method: "DELETE"});
                    toast("已删除（目录快照已备份）", "ok");
                    state.nb = null;
                    await renderModuleList();
                } catch (err) {
                    toast(err.message, "err");
                }
            });
        nbForm.querySelector("[data-nb-restore-note]").onclick = () => openNoteRestore(nb.id);
        nbForm.querySelector("[data-note-create]").onclick = () => openNoteForm(nb.id, null);
        nbForm.querySelectorAll("[data-note-open]").forEach((el) => (el.onclick = () => openNoteForm(nb.id, el.dataset.noteOpen, true)));
        nbForm.querySelectorAll("[data-note-edit]").forEach((el) => (el.onclick = () => openNoteForm(nb.id, el.dataset.noteEdit, true)));
        nbForm.querySelectorAll("[data-preview]").forEach((el) =>
            (el.onclick = (e) => {
                e.stopPropagation();
                window.open(previewUrl(el.dataset.preview, el.dataset.previewNb), "_blank");
            }),
        );
        nbForm.querySelectorAll("[data-note-del]").forEach((el) =>
            (el.onclick = () =>
                confirmModal("删除笔记", `确定删除笔记「${el.dataset.noteDel}」吗？<br>删除前会自动备份。`, async () => {
                    try {
                        await api(`/api/content/notebooks/${encId(nb.id)}/notes/${encId(el.dataset.noteDel)}`, {method: "DELETE"});
                        toast("已删除（已自动备份）", "ok");
                        await openNotebook(nb.id);
                    } catch (err) {
                        toast(err.message, "err");
                    }
                })),
        );
    } catch (err) {
        toast(err.message, "err");
    }
}

/** 笔记编辑/新建表单（noteFieldDef + body） */
async function openNoteForm(notebookId, noteId, isEdit = false) {
    const nb = state.nb;
    let detail = null;
    if (isEdit) {
        try {
            detail = await api(`/api/content/notebooks/${encId(notebookId)}/notes/${encId(noteId)}`);
        } catch (err) {
            toast(err.message, "err");
            return;
        }
    }
    const fields = state.module.noteFields || [];
    const rows = fields
        .map((f) => {
            let v = detail ? detail.fields[f.key] : undefined;
            // 新建笔记时日期字段默认填入当天，避免浏览器显示 yyyy/mm/日 占位符
            if (!isEdit && f.type === "date" && !v) v = todayStr();
            const req = f.required ? `<span class="req">*</span>` : "";
            const help = f.help ? `<span class="help">${esc(f.help)}</span>` : "";
            let control = fieldControlHtml(f, v);
            if (f.media && typeof v === "string" && v.trim()) control += mediaPreviewHtml(v.trim());
            return `<div class="form-row"><div class="row-head"><label>${esc(f.label)}${req}</label>${help}</div>${control}</div>`;
        })
        .join("");
    const errTip = detail?.error ? `<div class="error-tip">⚠ ${esc(detail.error)}</div>` : "";
    const unknownTip =
        detail?.unknownKeys?.length
            ? `<div class="unknown-tip">⚠ 笔记含未定义字段（只读）：${detail.unknownKeys.map((k) => `<code>${esc(k)}</code>`).join("")}</div>`
            : "";

    setPanelTitle(`${isEdit ? "编辑" : "新建"}笔记 · ${nb.name}`);
    const panel = $("#content-panel");
    panel.innerHTML = `<form class="form" id="note-form">
    ${errTip}${unknownTip}
    ${rows || ""}
    <div class="form-row">
      <div class="row-head"><label>笔记正文（Markdown）</label><span class="help">YAML 引号风格原样保留</span></div>
      <textarea class="body-editor" data-body>${esc(detail ? detail.body : "")}</textarea>
    </div>
    <div class="form-foot">
      <button type="submit" class="btn btn-primary">💾 保存笔记</button>
      <button type="button" class="btn" data-back>返回笔记本</button>
      ${isEdit ? `<button type="button" class="btn btn-info" data-preview-note>🔗 预览</button>` : ""}
    </div>
  </form>`;
    const form = $("#note-form");
    bindArrayEditor(form);
    form.querySelector("[data-back]").onclick = () => openNotebook(nb.id);
    const previewNoteBtn = form.querySelector("[data-preview-note]");
    if (previewNoteBtn) previewNoteBtn.onclick = () => window.open(previewUrl(noteId, notebookId), "_blank");
    form.onsubmit = async (e) => {
        e.preventDefault();
        const {data, body} = collectFormData(form);
        try {
            if (isEdit) {
                await api(`/api/content/notebooks/${encId(notebookId)}/notes/${encId(noteId)}`, {method: "PUT", body: {data, body}});
                toast("笔记已保存", "ok");
            } else {
                const r = await api(`/api/content/notebooks/${encId(notebookId)}/notes`, {method: "POST", body: {data, body}});
                toast(`笔记已创建 ${r.filename}`, "ok");
            }
            await openNotebook(notebookId);
        } catch (err) {
            toast(err.message, "err");
        }
    };
}

/** 恢复单篇笔记 md（备份名 → 目标文件名 = 备份 origin） */
async function openNoteRestore(notebookId) {
    try {
        const list = await api(`/api/content/notebooks/backups`);
        // 笔记备份 origin 形如「笔记本ID__笔记文件名」，只列出当前笔记本的备份
        const files = list.filter((b) => !b.isDirSnapshot && b.origin.startsWith(`${notebookId}__`));
        if (!files.length) {
            openModal("恢复笔记", `<div class="empty-hint">暂无笔记文件备份</div>`);
            return;
        }
        openModal(
            "恢复笔记到当前笔记本",
            `<div class="backup-list">${files
                .map(
                    (b) => `<div class="backup-item">
            <div><div class="bi-name">${esc(b.name)}</div><div class="bi-meta">${esc(b.time)} · ${fmtSize(b.size)}</div></div>
            <div class="bi-actions"><button class="btn btn-sm btn-info" data-r="${esc(b.name)}">恢复</button></div>
          </div>`,
                )
                .join("")}</div>
       <p style="font-size:12.5px;color:#9a7a52;margin-top:10px;">恢复后将以此备份的原始文件名覆盖当前笔记本中的同名笔记。</p>`,
        );
        $$("#modal-body [data-r]").forEach((b) =>
            (b.onclick = () => {
                confirmModal("恢复确认", `确定用「${b.dataset.r}」恢复吗？`, async () => {
                    try {
                        await api(`/api/content/notebooks/${encId(notebookId)}/restore-note`, {
                            method: "POST",
                            body: {backupName: b.dataset.r},
                        });
                        toast("笔记恢复成功", "ok");
                        closeModal();
                        await openNotebook(notebookId);
                    } catch (err) {
                        toast(err.message, "err");
                    }
                });
            }),
        );
    } catch (err) {
        toast(err.message, "err");
    }
}

/* ─────────── 配置管理：target 导航 ─────────── */
/** 配置侧边栏分组顺序（未收录分组排最后） */
const CFG_GROUP_ORDER = ["基础", "页面布局", "内容与文章", "互动功能", "外观美化"];

async function loadTargets() {
    const data = await api("/api/config");
    state.targets = data.targets;
    const nav = $("#target-nav");
    // 按 group 分组渲染（组内顺序 = targets.ts 数组顺序）
    const grouped = new Map();
    for (const t of state.targets) {
        const g = t.group || "其他";
        if (!grouped.has(g)) grouped.set(g, []);
        grouped.get(g).push(t);
    }
    const order = [...CFG_GROUP_ORDER, ...[...grouped.keys()].filter((g) => !CFG_GROUP_ORDER.includes(g))];
    let seq = 0;
    nav.innerHTML = order
        .filter((g) => grouped.has(g))
        .map(
            (g) => `<div class="nav-group">
        <div class="nav-group-title">${esc(g)}</div>
        ${grouped
                .get(g)
                .map((t) => `<button class="nav-item" data-target="${esc(t.id)}">
            <span class="no">${++seq}</span><span>${esc(t.name)}</span>
          </button>`)
                .join("")}
      </div>`,
        )
        .join("");
    $$(".nav-item", nav).forEach((b) => (b.onclick = () => selectTarget(b.dataset.target)));
    $("#target-count").textContent = `共 ${state.targets.length} 个`;
}

async function selectTarget(id) {
    try {
        $$("#target-nav .nav-item").forEach((b) => b.classList.toggle("active", b.dataset.target === id));
        const read = await api(`/api/config/${id}`);
        state.target = read;
        state.changes.clear();
        $("#config-panel-title").textContent = `${read.name} · 配置`;
        $("#btn-save-config").classList.remove("hidden");
        renderConfigPanel(read);
    } catch (err) {
        toast(err.message, "err");
    }
}

/* ─────────── 配置管理：字段分组与渲染 ─────────── */
function parseSegs(keyPath) {
    const segs = [];
    const re = /([^.[\]]+)|\[(\d+)\]/g;
    let m;
    while ((m = re.exec(keyPath)) !== null) segs.push(m[1] !== undefined ? {prop: m[1]} : {idx: Number(m[2])});
    return segs;
}

/** 分组：顶层单段字段 / 嵌套分组 / 对象数组元素字段（含深层如 local.playlist[0].name） */
function groupFields(fields) {
    const top = [];
    const groups = new Map(); // 组名 -> { nested: [], elems: Map<elemKey, {entries}> }
    let rawHtml = null;
    for (const f of fields) {
        if (f.keyPath === "__raw_html") {
            rawHtml = f;
            continue;
        }
        const segs = parseSegs(f.keyPath);
        if (segs.length === 1) {
            top.push(f);
            continue;
        }
        const gname = segs[0].prop;
        if (!groups.has(gname)) groups.set(gname, {nested: [], elems: new Map()});
        const g = groups.get(gname);
        // 对象数组元素字段（如 leftComponents[0].type / local.playlist[0].name）：
        // 元素 key 取 keyPath 中第一段下标结尾，保留其前面的完整属性路径，避免不同层级元素互相合并
        const bracketEnd = f.keyPath.indexOf("]");
        if (bracketEnd > 0 && f.keyPath.indexOf("[") > 0) {
            const elemKey = f.keyPath.slice(0, bracketEnd + 1);
            if (!g.elems.has(elemKey)) g.elems.set(elemKey, {entries: []});
            g.elems.get(elemKey).entries.push(f);
        } else {
            g.nested.push(f);
        }
    }
    return {top, groups, rawHtml};
}

/** 配置字段中英文对照：keyPath 逐段翻译（未收录词保留英文） */
const CFG_WORD_ZH = {
    title: "标题", subtitle: "副标题", name: "名称", description: "描述", type: "类型", path: "路径",
    src: "地址", url: "链接", link: "链接", links: "链接列表", color: "颜色", backgroundColor: "背景色",
    themeColor: "主题色", theme: "主题", hue: "色调", fixed: "固定值", defaultMode: "默认模式",
    pageWidth: "页面宽度", card: "卡片", border: "边框", followTheme: "跟随主题", favicon: "站点图标",
    sizes: "尺寸", navbar: "导航栏", logo: "标志", alt: "替代文本", width: "宽度", full: "占满整行",
    menuAlign: "菜单对齐", stickyNavbar: "吸顶导航", siteStartDate: "建站日期", timezone: "时区",
    pages: "页面开关", friends: "友链", sponsor: "赞助", guestbook: "留言板", bangumi: "番剧",
    gallery: "相册", anime: "动漫", books: "书架", movies: "影视", games: "游戏",
    changelog: "更新日志", routines: "日常规划", places: "足迹", notebooks: "笔记本", postList: "文章列表",
    categoryBar: "分类栏", foldArticle: "折叠文章", postListLayout: "文章列表布局", showTags: "显示标签",
    descriptionLines: "简介行数", allowSwitch: "允许切换布局", grid: "网格", masonry: "瀑布流",
    columnWidth: "列宽", post: "文章", rehypeCallouts: "提示框", showLastModified: "显示修改时间",
    outdatedThreshold: "过期阈值", sharePoster: "分享海报", generateOgImages: "生成 OG 图",
    userId: "用户 ID", mode: "模式", apiUrl: "接口地址", subjectBaseUrl: "条目地址",
    categoryOrder: "分类顺序", bilibili: "哔哩哔哩", uid: "UID", postsPerPage: "每页文章数",
    imageOptimization: "图片优化", formats: "格式", quality: "质量", noReferrerDomains: "免引荐域名",
    usage: "使用说明", showSponsorsList: "显示赞助名单", showComment: "显示评论",
    showButtonInPost: "文章内显示按钮", methods: "赞助方式", icon: "图标", qrCode: "收款码",
    enabled: "启用", sponsors: "赞助者", avatar: "头像", amount: "金额", date: "日期", enable: "启用",
    position: "位置", tabletSidebar: "平板侧边栏", hideSidebarOnPostPage: "文章页隐藏侧边栏",
    showBothSidebarsOnPostPage: "文章页显示双栏", leftComponents: "左侧组件", rightComponents: "右侧组件",
    showOnPostPage: "文章页显示", showTitle: "显示标题", hideOnNonPostPage: "非文章页隐藏",
    specificConfig: "专属配置", collapseThreshold: "折叠阈值", siteInfo: "站点信息",
    unknownBuildPlatform: "未知构建平台", calendar: "日历", showHeatmap: "热力图", ad: "广告",
    image: "图片", external: "新窗口打开", closable: "可关闭", padding: "内边距", all: "全部",
    content: "内容", text: "文本", mobileBottomComponents: "移动端底部组件", bio: "个人简介",
    showName: "显示名称", server: "服务器", lightTheme: "浅色主题", darkTheme: "深色主题",
    spineModelConfig: "骨骼模型配置", model: "模型", scale: "缩放", x: "X 偏移", y: "Y 偏移",
    corner: "角落", offsetX: "水平偏移", offsetY: "垂直偏移", size: "尺寸", height: "高度",
    interactive: "交互", clickAnimations: "点击动画", clickMessages: "点击消息",
    messageDisplayTime: "消息显示时长", idleAnimations: "待机动画", idleInterval: "待机间隔",
    responsive: "响应式", hideOnMobile: "移动端隐藏", mobileBreakpoint: "移动端断点", zIndex: "层级",
    opacity: "透明度", live2dWidgetConfig: "看板娘配置", volume: "音量", primaryColor: "主色",
    transitionDuration: "过渡时长", transitionType: "过渡效果", menus: "菜单", items: "菜单项",
    label: "标签", action: "动作", align: "对齐", tips: "提示", welcomeMessage: "欢迎语",
    messages: "消息列表", duration: "时长", interval: "间隔", offset: "偏移", showInNavbar: "导航栏显示",
    playMode: "播放模式", showLyrics: "显示歌词", playlists: "播放列表", playlistId: "歌单 ID",
    currentPlaylistId: "当前歌单 ID", meting: "歌单接口", fallbackApis: "备用接口", local: "本地",
    playlist: "本地歌单", artist: "歌手", lrc: "歌词", pluginCollapsible: "折叠插件",
    lineThreshold: "行数阈值", previewLines: "预览行数", defaultCollapsed: "默认折叠",
    pluginLanguageBadge: "语言徽章", switchable: "可切换", sakuraNum: "樱花数量", min: "最小", max: "最大",
    vertical: "垂直", rotation: "旋转", fadeSpeed: "淡入速度", enableInPost: "文章内启用",
    randomCoverImage: "随机封面", apis: "接口列表", fallback: "备用图", showLoading: "加载提示",
    twikoo: "Twikoo 评论", envId: "环境 ID", lang: "语言", visitorCount: "访问统计", jsUrl: "JS 地址",
    cssUrl: "CSS 地址", waline: "Waline 评论", serverURL: "服务地址", emoji: "表情", login: "登录方式",
    artalk: "Artalk 评论", locale: "语言地区", giscus: "Giscus 评论", repo: "仓库", repoId: "仓库 ID",
    category: "分类", categoryId: "分类 ID", mapping: "映射", strict: "严格模式",
    reactionsEnabled: "表情回应", emitMetadata: "元数据", inputPosition: "输入位置", loading: "加载方式",
    disqus: "Disqus 评论", shortname: "站点名", playerEnable: "播放器启用", desktop: "桌面端",
    mobile: "移动端", playerUrl: "播放地址", common: "通用", dimOpacity: "暗化透明度",
    playerMode: "播放器模式", homeText: "首页文字", titleSize: "标题字号", subtitleSize: "副标题字号",
    typewriter: "打字机", speed: "速度", deleteSpeed: "删除速度", pauseTime: "暂停时长",
    transparentMode: "透明模式", enableBlur: "模糊开关", blur: "模糊强度", waves: "波浪", gradient: "渐变",
    carousel: "轮播", transitionEffect: "过渡效果", banner: "横幅", overlay: "遮罩层",
    cardOpacity: "卡片透明度", fullscreen: "全屏", googleAnalyticsId: "Google 统计 ID",
    enablePythonMarkdownAdmonitions: "Python 提醒语法", show: "显示", hide: "隐藏", body: "正文",
    stats: "站点统计", showPostCount: "显示文章数", showCategoryCount: "显示分类数",
    showTagCount: "显示标签数", showTotalWords: "显示总字数", showRunningDays: "显示运行时长",
    showLastUpdate: "显示最后活动", province: "省份", city: "城市", district: "区县",
    visitCount: "到访次数", cover: "封面", keywords: "关键词", author: "作者",
    sourceLink: "原文链接", licenseName: "许可名称", licenseUrl: "许可链接", comment: "评论",
    password: "访问密码", passwordHint: "密码提示", imgurl: "头像", siteurl: "站点链接",
    weight: "权重", tags: "标签", published: "发布日期", updated: "更新时间", draft: "草稿",
    pinned: "置顶", categoryId: "分类 ID", featured: "推荐", order: "排序值", circle: "推文",
    moments: "朋友圈",
};

/** 配置字段中文标签：逐段翻译 keyPath（未收录词保留英文，camelCase 拆分兜底） */
function cfgLabelZh(keyPath) {
    return parseSegs(keyPath)
        .map((s) => {
            if (s.idx !== undefined) return `第 ${s.idx + 1} 项`;
            const w = s.prop;
            if (CFG_WORD_ZH[w]) return CFG_WORD_ZH[w];
            const parts = w.replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(/\s+/);
            return parts.map((p) => CFG_WORD_ZH[p.toLowerCase()] || p).join(" ");
        })
        .join(" · ");
}

/** 侧边栏组件 type 值 → 中文名 */
const CFG_WIDGET_ZH = {
    profile: "个人资料", announcement: "公告", categories: "分类", tags: "标签",
    sidebarToc: "侧边目录", advertisement: "广告", stats: "站点统计", calendar: "日历",
    music: "音乐播放器", siteInfo: "站点信息", umamiStats: "Umami 统计", changelog: "更新日志",
    weather: "天气预报", relationship: "恋爱计时器", recentUpdates: "最近更新",
};

/**
 * 对象数组元素标题：优先用组件 type 的中文名或名称类字段的值，
 * 让用户不点开也能知道「第 N 项」到底是什么（如「站点统计」「广告（第 1 个）」）。
 */
function elemLabelZh(elemKey, entries) {
    const idx = parseSegs(elemKey).find((s) => s.idx !== undefined);
    const idxText = idx ? `（第 ${idx.idx + 1} 个）` : "";
    const typeEntry = entries.find((e) => e.keyPath.endsWith(".type") && typeof e.value === "string");
    if (typeEntry) {
        const zh = CFG_WIDGET_ZH[typeEntry.value];
        if (zh) return `${zh} ${idxText}`.trim();
    }
    for (const suffix of [".label", ".name", ".title", ".url", ".content"]) {
        const e = entries.find((en) => en.keyPath.endsWith(suffix) && typeof en.value === "string" && en.value.trim() !== "");
        if (e) return `${e.value} ${idxText}`.trim();
    }
    return cfgLabelZh(elemKey);
}

/** 配置字段单行：中文标签 + 英文 keyPath 小字 */
function configFieldRow(entry, labelOverride) {
    const label = labelOverride || cfgLabelZh(entry.keyPath);
    return `<div class="form-row" data-cfg-row="${esc(entry.keyPath)}">
    <div class="row-head"><label>${esc(label)}</label><span class="kpath">${esc(entry.keyPath)}</span></div>
    ${configControlHtml(entry)}
  </div>`;
}

function configControlHtml(entry) {
    const {keyPath, value, isMedia} = entry;
    let control = "";
    if (typeof value === "boolean") {
        control = `<label style="display:flex;align-items:center;gap:10px;">
      <input type="checkbox" data-cfg="${esc(keyPath)}" ${value ? "checked" : ""}> ${value ? "是" : "否"}</label>`;
    } else if (typeof value === "number") {
        control = `<input type="number" step="any" data-cfg="${esc(keyPath)}" value="${esc(value)}">`;
    } else if (typeof value === "string") {
        control = `<input type="text" data-cfg="${esc(keyPath)}" value="${esc(value)}">`;
    } else if (value === null) {
        control = `<div class="readonly-row"><span class="fixed-val">null</span><span class="fixed-tag">空值字段，如需修改请到源码</span></div>`;
    } else {
        control = `<div class="readonly-row"><span class="fixed-val">${esc(JSON.stringify(value))}</span><span class="fixed-tag">只读结构</span></div>`;
    }
    if (isMedia && typeof value === "string") control += mediaPreviewHtml(value);
    return control;
}

const VIDEO_RE = /\.(mp4|webm|ogg|ogv|mov|m4v)(\?.*)?$/i;

function mediaPreviewHtml(value) {
    if (typeof value !== "string" || value === "") return "";
    if (/^https?:\/\//i.test(value)) {
        // 仅明确视频扩展名才用 <video>；其余一律按图片（很多图床/API 链接无扩展名）
        if (VIDEO_RE.test(value)) {
            return `<div class="media-preview"><video src="${esc(value)}" controls preload="metadata"></video></div>`;
        }
        return `<div class="media-preview"><img src="${esc(value)}" alt="媒体预览" loading="lazy" onerror="this.outerHTML='<div class=media-hint>图片加载失败</div>'"></div>`;
    }
    return `<div class="media-hint">相对路径资源（${esc(value)}）无法在后台预览，请到博客站点查看</div>`;
}

/** 标量数组编辑器（整体提交） */
function configArrayEditor(entry) {
    const {keyPath, value} = entry;
    const items = Array.isArray(value) ? value : [];
    const rows = items
        .map(
            (it, i) => `<div class="array-row">
        <input type="text" data-cfgarr="${esc(keyPath)}" data-cfgarr-i="${i}" value="${esc(typeof it === "string" ? it : "")}">
        <button type="button" class="btn btn-sm btn-danger mini" data-cfgarr-del="${i}" data-cfgarr-key="${esc(keyPath)}">✕</button>
        <button type="button" class="btn btn-sm mini" data-cfgarr-up="${i}" data-cfgarr-key="${esc(keyPath)}">↑</button>
        <button type="button" class="btn btn-sm mini" data-cfgarr-down="${i}" data-cfgarr-key="${esc(keyPath)}">↓</button>
      </div>`,
        )
        .join("");
    return `<div class="form-row">
    <div class="row-head"><label>${esc(cfgLabelZh(keyPath))}</label><span class="kpath">${esc(keyPath)}</span></div>
    <div class="array-editor" data-cfgarr-root="${esc(keyPath)}">
      ${rows || `<div class="array-hint">（空数组）</div>`}
      <button type="button" class="btn btn-sm btn-info array-add" data-cfgarr-add="${esc(keyPath)}">＋ 添加一项</button>
    </div>
  </div>`;
}

function emitConfigArrayChange(keyPath) {
    const root = document.querySelector(`[data-cfgarr-root="${CSS.escape(keyPath)}"]`);
    const arr = [];
    root.querySelectorAll("[data-cfgarr]").forEach((el) => {
        const v = el.value;
        if (v !== "") arr[Number(el.dataset.cfgarrI)] = v;
    });
    state.changes.set(keyPath, {value: arr.filter((v) => v !== undefined)});
    refreshConfigSaveCount();
}

function bindConfigArrayEditor(container) {
    container.querySelectorAll("[data-cfgarr-add]").forEach((b) =>
        (b.onclick = () => {
            const key = b.dataset.cfgarrAdd;
            const root = container.querySelector(`[data-cfgarr-root="${CSS.escape(key)}"]`);
            const n = root.querySelectorAll(".array-row").length;
            const row = document.createElement("div");
            row.className = "array-row";
            row.innerHTML = `<input type="text" data-cfgarr="${esc(key)}" data-cfgarr-i="${n}" value="">
        <button type="button" class="btn btn-sm btn-danger mini" data-cfgarr-del="${n}" data-cfgarr-key="${esc(key)}">✕</button>
        <button type="button" class="btn btn-sm mini" data-cfgarr-up="${n}" data-cfgarr-key="${esc(key)}">↑</button>
        <button type="button" class="btn btn-sm mini" data-cfgarr-down="${n}" data-cfgarr-key="${esc(key)}">↓</button>`;
            root.insertBefore(row, root.querySelector(".array-add"));
            bindConfigArrayEditor(container);
            row.querySelector("input").focus();
            emitConfigArrayChange(key);
        }),
    );
    container.querySelectorAll("[data-cfgarr-del]").forEach((b) =>
        (b.onclick = () => {
            const key = b.dataset.cfgarrKey;
            const root = container.querySelector(`[data-cfgarr-root="${CSS.escape(key)}"]`);
            root.querySelectorAll(".array-row")[Number(b.dataset.cfgarrDel)]?.remove();
            reindexConfigArray(root);
            emitConfigArrayChange(key);
        }),
    );
    container.querySelectorAll("[data-cfgarr-up]").forEach((b) =>
        (b.onclick = () => {
            const key = b.dataset.cfgarrKey;
            const root = container.querySelector(`[data-cfgarr-root="${CSS.escape(key)}"]`);
            const rows = [...root.querySelectorAll(".array-row")];
            const i = Number(b.dataset.cfgarrUp);
            if (i > 0 && rows[i]) {
                root.insertBefore(rows[i], rows[i - 1]);
                reindexConfigArray(root);
                emitConfigArrayChange(key);
            }
        }),
    );
    container.querySelectorAll("[data-cfgarr-down]").forEach((b) =>
        (b.onclick = () => {
            const key = b.dataset.cfgarrKey;
            const root = container.querySelector(`[data-cfgarr-root="${CSS.escape(key)}"]`);
            const rows = [...root.querySelectorAll(".array-row")];
            const i = Number(b.dataset.cfgarrDown);
            if (i < rows.length - 1 && rows[i]) {
                root.insertBefore(rows[i + 1], rows[i]);
                reindexConfigArray(root);
                emitConfigArrayChange(key);
            }
        }),
    );
    container.querySelectorAll("[data-cfgarr]").forEach((el) =>
        (el.oninput = () => emitConfigArrayChange(el.dataset.cfgarr)),
    );
}

function reindexConfigArray(root) {
    root.querySelectorAll(".array-row").forEach((row, i) => {
        row.querySelector("input").dataset.cfgarrI = String(i);
        const [del, up, down] = row.querySelectorAll("button");
        del.dataset.cfgarrDel = String(i);
        up.dataset.cfgarrUp = String(i);
        down.dataset.cfgarrDown = String(i);
    });
}

/* ============ 全站访问口令：受保护页面快捷勾选 ============ */
/** 博客可直接勾选受保护的页面栏目（路径前缀 + 展示名；与 src/pages 路由保持一致） */
const ACCESS_KNOWN_PAGES = [
    ["/posts/", "全部文章"],
    ["/archive/", "归档"],
    ["/categories/", "分类"],
    ["/tags/", "标签"],
    ["/gallery/", "相册"],
    ["/books/", "书架"],
    ["/games/", "游戏"],
    ["/movies/", "影视"],
    ["/travel/", "足迹"],
    ["/plans/", "规划"],
    ["/notebooks/", "笔记本"],
    ["/friends/", "友链"],
    ["/website/", "网站导航"],
    ["/moments/", "朋友圈"],
    ["/circle/", "推文"],
    ["/bangumi/", "番组计划"],
    ["/anime/", "追番"],
    ["/changelog/", "更新日志"],
    ["/sponsor/", "打赏"],
    ["/guestbook/", "留言板"],
    ["/about/", "关于"],
    ["/search/", "搜索"],
];
const ACCESS_KNOWN_SET = new Set(ACCESS_KNOWN_PAGES.map((k) => k[0]));

function normPrefix(p) {
    let s = String(p).trim();
    if (s && !s.endsWith("/")) s += "/";
    return s;
}

/** protectedRoutes 专用编辑器：勾选栏目 + 自定义路径前缀两用 */
function accessPageEditor(entry) {
    const {keyPath, value} = entry;
    const items = (Array.isArray(value) ? value : []).map((it) => String(it));
    const checked = new Set(items.map(normPrefix));
    const custom = items.filter((p) => !ACCESS_KNOWN_SET.has(normPrefix(p)));
    const chips = ACCESS_KNOWN_PAGES.map(
        ([p, label]) => `<label class="acc-chip"><input type="checkbox" data-acc-p="${esc(p)}" ${checked.has(p) ? "checked" : ""}> ${esc(label)}</label>`,
    ).join("");
    return `<div class="form-row">
    <div class="row-head"><label>受保护页面（勾选即保护该栏目下所有页面）</label><span class="kpath">${esc(keyPath)}</span></div>
    <div class="access-page-box" data-acc-root="${esc(keyPath)}">
      <div class="acc-chips">${chips || ""}</div>
      <div class="acc-custom">
        <div class="acc-hint">自定义路径前缀（以 / 开头，用空格或逗号分隔）：</div>
        <input type="text" data-acc-custom="${esc(keyPath)}" value="${esc(custom.join(" "))}" placeholder="/custom/page/">
      </div>
    </div>
  </div>`;
}

function emitAccessChange(keyPath) {
    const root = document.querySelector(`[data-acc-root="${CSS.escape(keyPath)}"]`);
    if (!root) return;
    const arr = [];
    root.querySelectorAll("[data-acc-p]").forEach((el) => {
        if (el.checked) arr.push(el.dataset.accP);
    });
    const custom = (root.querySelector("[data-acc-custom]")?.value || "")
        .split(/[\s,，、;；]+/).map((s) => s.trim()).filter(Boolean);
    state.changes.set(keyPath, {value: [...arr, ...custom]});
    refreshConfigSaveCount();
}

function bindAccessPageEditor(container) {
    container.querySelectorAll("[data-acc-root]").forEach((root) => {
        const key = root.dataset.accRoot;
        root.querySelectorAll("[data-acc-p]").forEach((el) => (el.onchange = () => emitAccessChange(key)));
        root.querySelector("[data-acc-custom]").oninput = () => emitAccessChange(key);
    });
}

/** 对象数组编辑器：元素卡片 + 增删拖拽（操作即时保存，保持字段一致） */
function configObjArrayEditor(entry) {
    const {keyPath, value} = entry;
    const items = Array.isArray(value) ? value : [];
    const elems = items
        .map((it, i) => {
            const o = it && typeof it === "object" ? it : {};
            const first = Object.values(o).find((v) => typeof v === "string" && v) || "";
            const summary = first ? `${esc(first)}` : `{ ${Object.keys(o).join(", ") || "空对象"} }`;
            return `<div class="obj-elem">
        <div class="oe-summary">${i + 1}. ${summary}</div>
        <div class="oe-actions">
          <button type="button" class="btn btn-sm mini" data-obj-up="${i}" data-obj-key="${esc(keyPath)}">↑</button>
          <button type="button" class="btn btn-sm mini" data-obj-down="${i}" data-obj-key="${esc(keyPath)}">↓</button>
          <button type="button" class="btn btn-sm btn-danger mini" data-obj-del="${i}" data-obj-key="${esc(keyPath)}">✕</button>
        </div>
      </div>`;
        })
        .join("");
    return `<div class="form-row">
    <div class="row-head"><label>${esc(cfgLabelZh(keyPath))}</label><span class="kpath">${esc(keyPath)}</span></div>
    <div class="obj-array" data-obj-root="${esc(keyPath)}">
      ${elems || `<div class="array-hint">（空数组）</div>`}
      <button type="button" class="btn btn-sm btn-info array-add" data-obj-add="${esc(keyPath)}">＋ 添加元素</button>
    </div>
  </div>`;
}

/** 剔除对象中的 undefined 占位（常量引用字段），避免整体写回变成 null */
function cleanObj(o) {
    const r = {};
    for (const [k, v] of Object.entries(o)) if (v !== undefined) r[k] = v;
    return r;
}

function bindConfigObjArray(container) {
    container.querySelectorAll("[data-obj-root]").forEach((rootEl) => {
        const key = rootEl.dataset.objRoot;
        const getCurrent = () => {
            const entry = state.target.fields.find((f) => f.keyPath === key);
            return Array.isArray(entry?.value) ? entry.value.map((o) => (o && typeof o === "object" ? cleanObj(o) : {})) : [];
        };
        rootEl.querySelectorAll("[data-obj-add]").forEach((b) =>
            (b.onclick = () => {
                const arr = getCurrent();
                arr.push({});
                persistObjArray(key, arr, "已添加元素");
            }),
        );
        rootEl.querySelectorAll("[data-obj-del]").forEach((b) =>
            (b.onclick = () => {
                const arr = getCurrent();
                arr.splice(Number(b.dataset.objDel), 1);
                persistObjArray(key, arr, "已删除元素");
            }),
        );
        rootEl.querySelectorAll("[data-obj-up]").forEach((b) =>
            (b.onclick = () => {
                const arr = getCurrent();
                const i = Number(b.dataset.objUp);
                if (i > 0 && arr[i]) {
                    [arr[i - 1], arr[i]] = [arr[i], arr[i - 1]];
                    persistObjArray(key, arr, "已上移元素");
                }
            }),
        );
        rootEl.querySelectorAll("[data-obj-down]").forEach((b) =>
            (b.onclick = () => {
                const arr = getCurrent();
                const i = Number(b.dataset.objDown);
                if (i < arr.length - 1 && arr[i]) {
                    [arr[i + 1], arr[i]] = [arr[i], arr[i + 1]];
                    persistObjArray(key, arr, "已下移元素");
                }
            }),
        );
    });
}

/** 对象数组结构变更：即时保存 → 重新加载 target（刷新元素字段） */
async function persistObjArray(keyPath, arr, doneMsg) {
    try {
        const data = await api(`/api/config/${state.target.targetId}`, {
            method: "POST",
            body: {changes: [{keyPath, value: arr}]},
        });
        toast(`${doneMsg}，已保存（${data.saved} 项）`, "ok");
        state.changes.delete(keyPath);
        await selectTarget(state.target.targetId);
    } catch (err) {
        toast(err.message, "err");
    }
}

/* ─────────── 配置管理：面板渲染与保存 ─────────── */

/** 侧栏组件可补充的可选字段（key, 中文名, 默认值，type 用于后台解析输入） */
const CFG_WIDGET_EXTRA_FIELDS = [
    {key: "side", label: "归属侧（side）", hint: "left / right：将组件固定到左侧或右侧", def: ""},
    {key: "order", label: "排序（order）", hint: "同侧内数字越小越靠前", def: 0},
    {key: "showTitle", label: "显示标题（showTitle）", hint: "true / false", def: true},
    {key: "position", label: "位置（position）", hint: "top 固定顶部 / sticky 粘性跟随", def: "top"},
    {key: "showOnPostPage", label: "文章页显示（showOnPostPage）", hint: "true / false", def: true},
    {
        key: "hideOnNonPostPage",
        label: "非文章页隐藏（hideOnNonPostPage）",
        hint: "true / false（true=仅文章页显示）",
        def: true
    },
];

/** 是否为侧栏组件元素面板（leftComponents[N] / rightComponents[N]） */
function isSidebarComponentElem(elemKey) {
    return /^(?:leftComponents|rightComponents)\[\d+\]$/.test(elemKey);
}

/** 侧栏组件快速控制：归属侧(left/right) + 排序(order)，无需改源码 */
function sideQuickControl(elemKey, info) {
    const sideEnt = (info.entries || []).find((f) => f.keyPath.endsWith(".side"));
    const orderEnt = (info.entries || []).find((f) => f.keyPath.endsWith(".order"));
    const defaultSide = elemKey.startsWith("rightComponents") ? "right" : "left";
    const curSide = sideEnt ? (sideEnt.value === "right" ? "right" : "left") : defaultSide;
    const curOrder = orderEnt ? orderEnt.value : "";
    return `<div class="side-quick form-row">
    <div class="row-head"><label>⚙ 组件位置</label></div>
    <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
      <label>归属侧：</label>
      <select class="side-quick-side" data-side-quick-side="${esc(elemKey)}">
        <option value="left"${curSide === "left" ? " selected" : ""}>左侧栏</option>
        <option value="right"${curSide === "right" ? " selected" : ""}>右侧栏</option>
      </select>
      <label>排序：</label>
      <input type="number" class="side-quick-order" data-side-quick-order="${esc(elemKey)}" value="${esc(String(curOrder))}" placeholder="越小越靠前" style="width:84px;">
      <button type="button" class="btn btn-sm btn-info" data-side-quick-save="${esc(elemKey)}">保存位置</button>
    </div>
  </div>`;
}

/** 绑定侧栏组件快速控制：保存 side / order */
function bindSideQuick(panel) {
    panel.querySelectorAll("[data-side-quick-save]").forEach((btn) => {
        const elemKey = btn.dataset.sideQuickSave;
        const sideSel = panel.querySelector(`[data-side-quick-side="${CSS.escape(elemKey)}"]`);
        const orderInp = panel.querySelector(`[data-side-quick-order="${CSS.escape(elemKey)}"]`);
        btn.onclick = async () => {
            const side = sideSel ? sideSel.value : "left";
            let order = orderInp ? parseInt(orderInp.value, 10) : NaN;
            if (isNaN(order)) order = 0;
            const changes = [{keyPath: `${elemKey}.side`, value: side}, {keyPath: `${elemKey}.order`, value: order}];
            try {
                await api(`/api/config/${state.target.targetId}`, {method: "POST", body: {changes}});
                toast(`已保存「${elemKey}」为 ${side === "right" ? "右侧栏" : "左侧栏"}，排序 ${order}`, "ok");
                await selectTarget(state.target.targetId);
            } catch (err) {
                toast(err.message, "err");
            }
        };
    });
}

/** 渲染「＋ 添加可选字段」行（仅侧栏组件面板提供） */
function sideAddFieldRow(elemKey) {
    const opts = CFG_WIDGET_EXTRA_FIELDS.map(
        (f) => `<option value="${esc(f.key)}">${esc(f.label)}</option>`,
    ).join("");
    return `<div class="add-field-row form-row">
    <div class="row-head"><label>＋ 添加可选字段</label><span class="kpath">补充后即可在后台编辑</span></div>
    <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
      <select class="addfield-key" data-addfield-key="${esc(elemKey)}" style="min-width:220px;">
        ${opts}
      </select>
      <input class="addfield-val" data-addfield-val="${esc(elemKey)}" type="text" placeholder="值，如 right / 1 / 是">
      <button type="button" class="btn btn-sm btn-info" data-addfield-add="${esc(elemKey)}">添加并保存</button>
    </div>
    <div class="addfield-hint" data-addfield-hint="${esc(elemKey)}" style="font-size:12px;color:#888;margin-top:4px;"></div>
  </div>`;
}

/** 解析用户输入的可选字段值：真/假→布尔，纯数字→数字，其余字符串 */
function parseExtraFieldValue(raw) {
    const s = String(raw).trim();
    if (s === "") return {t: ""};
    if (s === "true" || s === "是" || s === "yes") return {t: true};
    if (s === "false" || s === "否" || s === "no") return {t: false};
    if (/^-?\d+(\.\d+)?$/.test(s)) return {t: Number(s)};
    return {t: s};
}

/** 绑定侧栏组件「添加可选字段」交互 */
function bindSideAddField(panel) {
    panel.querySelectorAll("[data-addfield-key]").forEach((sel) => {
        const elemKey = sel.dataset.addfieldKey;
        const valInput = panel.querySelector(`[data-addfield-val="${CSS.escape(elemKey)}"]`);
        const hint = panel.querySelector(`[data-addfield-hint="${CSS.escape(elemKey)}"]`);
        const btn = panel.querySelector(`[data-addfield-add="${CSS.escape(elemKey)}"]`);
        const fieldOf = (k) => CFG_WIDGET_EXTRA_FIELDS.find((f) => f.key === k);
        const updateHint = () => {
            const f = fieldOf(sel.value);
            if (hint) hint.textContent = f ? f.hint : "";
            if (valInput) valInput.placeholder = f ? String(f.def) : "值";
        };
        sel.addEventListener("change", updateHint);
        updateHint();
        if (btn) btn.onclick = async () => {
            const f = fieldOf(sel.value);
            if (!f) return;
            const parsed = parseExtraFieldValue(valInput.value !== "" ? valInput.value : f.def);
            if (parsed.t === "") {
                toast("请输入字段值", "err");
                return;
            }
            const keyPath = `${elemKey}.${sel.value}`;
            try {
                const data = await api(`/api/config/${state.target.targetId}`, {
                    method: "POST",
                    body: {changes: [{keyPath, value: parsed.t}]},
                });
                toast(`已添加并保存「${sel.value}」字段`, "ok");
                await selectTarget(state.target.targetId);
            } catch (err) {
                toast(err.message, "err");
            }
        };
    });
}

/* ─────────── 导航菜单：专用树形编辑器 ─────────── */

/** 页面开关（pagesConfig）可选项，供节点「关联功能开关」下拉 */
const NAV_PAGE_KEYS = [
    ["", "（不关联，始终按 enabled 显示）"],
    ["friends", "友链页面开关"],
    ["moments", "朋友圈页面开关"],
    ["circle", "推文页面开关"],
    ["sponsor", "打赏页面开关"],
    ["guestbook", "留言板页面开关"],
    ["bangumi", "番组计划开关"],
    ["gallery", "相册开关"],
    ["anime", "追番开关"],
    ["books", "书架开关"],
    ["movies", "影视开关"],
    ["games", "游戏开关"],
    ["changelog", "更新日志开关"],
    ["routines", "规划开关"],
    ["places", "足迹开关"],
    ["notebooks", "笔记本开关"],
    ["postList", "文章列表开关"],
];

/** 沿「路径段」数组在树中取节点（段为数字=数组下标，字符串=对象键） */
function navGet(tree, segs) {
    let o = tree;
    for (const s of segs) {
        if (o == null) return null;
        if (typeof s === "number") o = o[s];
        else if (typeof s === "string") o = o ? o[s] : undefined;
        else o = o[s];
    }
    return o;
}

/** 把工作副本中的节点整理为可写回 TS 的干净结构 */
function navCleanNode(n) {
    const out = {name: stringish(n.name), url: stringish(n.url)};
    // 关联页面开关的节点：显隐完全由页面开关决定，不再写 enabled（避免出现第二个开关）
    if (!n.pageKey) out.enabled = n.enabled !== false;
    // 外链：显式标记为外链，或 URL 以 http(s):// 或 // 开头（博客端按 external 决定是否新窗口打开）
    if (n.external === true || /^(https?:)?\/\//.test(out.url)) out.external = true;
    if (n.icon) out.icon = String(n.icon);
    if (n.pageKey) out.pageKey = String(n.pageKey);
    if (Array.isArray(n.children) && n.children.length) {
        out.children = n.children.map(navCleanNode);
    }
    return out;
}

function stringish(v) {
    return typeof v === "string" ? v : v == null ? "" : String(v);
}

/** 生成左侧菜单树列表 HTML：每行=缩进+折叠箭头+名称（+外链/隐藏角标），点击选中 */
function navListHtml(list, segs, collapsed, selectedKey) {
    if (!Array.isArray(list) || list.length === 0) {
        return `<div class="array-hint">${segs.length === 0 ? "（暂无菜单，点下方＋添加）" : "（无子项）"}</div>`;
    }
    return list
        .map((node, i) => {
            // segs 指向真实路径：根列表路径为 []，子列表路径为 [父..., "children"]
            const nodeSegs = [...segs, i];
            const nodeKey = nodeSegs.join("|");
            const dataSegs = JSON.stringify(nodeSegs);
            const kids = Array.isArray(node.children) ? node.children : [];
            const hasKids = kids.length > 0;
            const open = !collapsed.has(nodeKey);
            const selected = selectedKey === nodeKey;
            const hidden = node.enabled === false;
            const isExt = /^(https?:)?\/\//.test(stringish(node.url));
            let row = `<div class="nt-row${selected ? " nt-sel" : ""}" data-nsf="select" data-segs="${esc(dataSegs)}" style="--depth:${segs.length}">
        ${hasKids ? `<button type="button" class="nt-arrow" data-nsf="toggle-kids" data-segs="${esc(dataSegs)}" title="展开/收起">${open ? "▾" : "▸"}</button>` : `<span class="nt-arrow nt-arrow-empty"></span>`}
        <span class="nt-name">${esc(stringish(node.name) || "（未命名）")}</span>
        ${isExt ? `<span class="nt-tag">外链</span>` : ""}
        ${hidden ? `<span class="nt-tag nt-tag-hide">隐藏</span>` : ""}
      </div>`;
            if (hasKids && open) row += navListHtml(kids, nodeSegs.concat(["children"]), collapsed, selectedKey);
            return row;
        })
        .join("");
}

/** 右侧编辑面板：选中节点的字段表单 + 操作按钮 */
function navEditPanelHtml(node, segs) {
    if (!node || !segs) {
        return `<div class="array-hint">← 请先在左侧点选一个菜单项进行编辑</div>`;
    }
    const dataSegs = JSON.stringify(segs);
    return `<div class="form-row"><div class="row-head"><label>菜单名称</label></div>
        <input type="text" data-nsf="name" data-segs="${esc(dataSegs)}" value="${esc(stringish(node.name))}" placeholder="菜单名"></div>
      <div class="form-row"><div class="row-head"><label>链接</label><span class="kpath">站内路径如 /posts/，或 http(s):// 外链</span></div>
        <input type="text" data-nsf="url" data-segs="${esc(dataSegs)}" value="${esc(stringish(node.url))}" placeholder="/路径/ 或 https://"></div>
      <div class="form-row"><div class="row-head"><label>图标（可选）</label><span class="kpath">iconify 图标名，如 material-symbols:home</span></div>
        <input type="text" data-nsf="icon" data-segs="${esc(dataSegs)}" value="${esc(stringish(node.icon))}" placeholder="material-symbols:home"></div>
      <div class="form-row"><div class="row-head"><label>关联页面开关</label><span class="kpath">对应功能页关闭时该菜单隐藏（如 circle/friends）</span></div>
        <select class="nn-pagekey" data-nsf="pageKey" data-segs="${esc(dataSegs)}">${
            NAV_PAGE_KEYS.map(([k, lbl]) => `<option value="${esc(k)}" ${node.pageKey === k ? "selected" : ""}>${esc(lbl)}</option>`).join("")
        }</select></div>
      <label class="nc-toggle"><input type="checkbox" data-nsf="enabled" data-segs="${esc(dataSegs)}" ${node.enabled === false ? "" : "checked"} ${node.pageKey ? "disabled" : ""}> 在导航中显示</label>
      ${node.pageKey ? `<div class="array-hint">该节点已关联页面开关，显隐由「页面开关」中的对应页面决定。</div>` : ""}
      <div class="nt-ops">
        <button type="button" class="btn btn-sm btn-info" data-nsf="addchild" data-segs="${esc(dataSegs)}">＋ 添加子项</button>
        <button type="button" class="btn btn-sm" data-nsf="addsib" data-segs="${esc(dataSegs)}">＋ 添加同级</button>
        <button type="button" class="btn btn-sm" data-nact="up" data-segs="${esc(dataSegs)}">↑ 上移</button>
        <button type="button" class="btn btn-sm" data-nact="down" data-segs="${esc(dataSegs)}">↓ 下移</button>
        <button type="button" class="btn btn-sm btn-danger" data-nact="del" data-segs="${esc(dataSegs)}">✕ 删除</button>
      </div>`;
}

/** 渲染「导航菜单」专用树形编辑器：左=菜单树列表，右=选中项编辑面板 */
function renderNavMenuPanel(read) {
    const panel = $("#config-panel");
    let html = "";
    if (read.saveNote) html += `<div class="save-note">📌 ${esc(read.saveNote)}</div>`;
    const menusRaw = read.fields.find((f) => f.keyPath === "menus");
    state.navTree = (menusRaw && Array.isArray(menusRaw.value) ? menusRaw.value : []);
    state.navCollapsed = new Set();
    state.navSelected = null;
    html += `<div class="form-row"><div class="row-head"><label>顶部导航菜单树</label><span class="kpath">menus（左侧点选菜单 → 右侧编辑其名称/链接/图标/显隐/关联页面；↑↓排序、＋增项、✕删除）</span></div>
    <div class="nav-split">
      <div class="nav-tree" data-nav-root>${navListHtml(state.navTree, [], state.navCollapsed, null)}</div>
      <div class="nav-edit" data-nav-edit>${navEditPanelHtml(null, null)}</div>
    </div>
    <button type="button" class="btn btn-sm btn-info nav-root-add" data-nsf="addroot">＋ 添加顶级菜单</button>
  </div>`;
    html += `<div class="config-savebar">
    <button class="btn btn-primary" id="btn-nav-save">💾 保存导航菜单</button>
    <span class="sb-count" id="nav-changed-count">${state.navDirty ? "已修改（未保存）" : ""}</span>
  </div>`;
    panel.innerHTML = html;
    bindNavMenuEditor(panel);
}

/** 提交导航树（整体写回 menus） */
async function persistNavTree(msg) {
    try {
        const value = state.navTree.map(navCleanNode);
        const data = await api(`/api/config/${state.target.targetId}`, {
            method: "POST",
            body: {changes: [{keyPath: "menus", value}]},
        });
        toast(`${msg}，已保存（${data.saved} 项）`, "ok");
        state.navDirty = false;
        await selectTarget(state.target.targetId);
    } catch (err) {
        toast(err.message, "err");
    }
}

function setNavDirty() {
    state.navDirty = true;
    const el = $("#nav-changed-count");
    if (el) el.textContent = "已修改（未保存）";
}

function bindNavMenuEditor(panel) {
    // 左侧行：点击选中
    panel.querySelectorAll("[data-nsf=select]").forEach((row) => {
        row.addEventListener("click", () => {
            state.navSelected = JSON.parse(row.dataset.segs);
            rerenderNavTree(panel);
        });
    });
    // 折叠/展开子项（箭头）
    panel.querySelectorAll("[data-nsf=toggle-kids]").forEach((b) => {
        b.addEventListener("click", (e) => {
            e.stopPropagation();
            const key = JSON.parse(b.dataset.segs).join("|");
            if (state.navCollapsed.has(key)) state.navCollapsed.delete(key);
            else state.navCollapsed.add(key);
            rerenderNavTree(panel);
        });
    });
    // 右侧编辑表单：就地更新工作副本，不重渲染（避免失焦）
    panel.querySelectorAll("[data-nav-edit] [data-nsf]").forEach((el) => {
        const f = el.dataset.nsf;
        if (f === "addchild" || f === "addsib") return;
        const apply = () => {
            const node = navGet(state.navTree, JSON.parse(el.dataset.segs));
            if (!node) return;
            if (f === "name") node.name = el.value;
            else if (f === "url") node.url = el.value;
            else if (f === "enabled") node.enabled = el.checked;
            else if (f === "icon") node.icon = el.value === "" ? undefined : el.value;
            else if (f === "pageKey") node.pageKey = el.value === "" ? undefined : el.value;
            setNavDirty();
        };
        if (el.type === "checkbox" || el.tagName === "SELECT") el.addEventListener("change", apply);
        else el.addEventListener("input", apply);
    });
    // 结构操作：添加顶级菜单
    panel.querySelectorAll("[data-nsf=addroot]").forEach((b) => {
        b.addEventListener("click", () => {
            state.navTree.push({name: "", url: "", enabled: true});
            state.navSelected = [state.navTree.length - 1];
            setNavDirty();
            rerenderNavTree(panel);
        });
    });
    // 添加子项 / 添加同级（作用于当前选中节点）
    panel.querySelectorAll("[data-nsf=addchild]").forEach((b) => {
        b.addEventListener("click", () => {
            const segs = JSON.parse(b.dataset.segs);
            const node = navGet(state.navTree, segs);
            if (!node) return;
            if (!Array.isArray(node.children)) node.children = [];
            node.children.push({name: "", url: "", enabled: true});
            state.navCollapsed.delete(segs.join("|"));
            state.navSelected = [...segs, node.children.length - 1];
            setNavDirty();
            rerenderNavTree(panel);
        });
    });
    panel.querySelectorAll("[data-nsf=addsib]").forEach((b) => {
        b.addEventListener("click", () => {
            const segs = JSON.parse(b.dataset.segs);
            if (segs.length === 0) return;
            const idx = segs[segs.length - 1];
            const parent = segs.length > 1 ? navGet(state.navTree, segs.slice(0, -1)) : state.navTree;
            if (!Array.isArray(parent)) return;
            parent.splice(idx + 1, 0, {name: "", url: "", enabled: true});
            state.navSelected = [...segs.slice(0, -1), idx + 1];
            setNavDirty();
            rerenderNavTree(panel);
        });
    });
    // 上移/下移/删除（作用于当前选中节点）
    panel.querySelectorAll("[data-nact]").forEach((b) => {
        b.addEventListener("click", () => {
            const segs = JSON.parse(b.dataset.segs);
            const act = b.dataset.nact;
            if (segs.length === 0) return;
            const idx = segs[segs.length - 1];
            const parent = segs.length > 1 ? navGet(state.navTree, segs.slice(0, -1)) : state.navTree;
            if (!Array.isArray(parent) || idx == null) return;
            if (act === "del") {
                parent.splice(idx, 1);
                state.navSelected = null;
            } else if (act === "up") {
                if (idx > 0) {
                    [parent[idx - 1], parent[idx]] = [parent[idx], parent[idx - 1]];
                    state.navSelected = [...segs.slice(0, -1), idx - 1];
                }
            } else if (act === "down") {
                if (idx < parent.length - 1) {
                    [parent[idx + 1], parent[idx]] = [parent[idx], parent[idx + 1]];
                    state.navSelected = [...segs.slice(0, -1), idx + 1];
                }
            }
            setNavDirty();
            rerenderNavTree(panel);
        });
    });
    // 保存
    const saveBtn = panel.querySelector("#btn-nav-save");
    if (saveBtn) saveBtn.onclick = () => persistNavTree("导航菜单已修改");
}

function rerenderNavTree(panel) {
    const selKey = state.navSelected ? state.navSelected.join("|") : null;
    const treeRoot = document.querySelector("[data-nav-root]");
    if (treeRoot) treeRoot.innerHTML = navListHtml(state.navTree, [], state.navCollapsed, selKey);
    const editBox = document.querySelector("[data-nav-edit]");
    if (editBox) editBox.innerHTML = navEditPanelHtml(state.navSelected ? navGet(state.navTree, state.navSelected) : null, state.navSelected);
    bindNavMenuEditor(panel);
}

function renderConfigPanel(read) {
    if (read.targetId === "navMenu") {
        renderNavMenuPanel(read);
        return;
    }
    // 页面开关：只展示各页面的 enabled 字段，路由/预取/清理策略由源码维护
    if (read.targetId === "pages") {
        read = {...read, fields: read.fields.filter((f) => f.keyPath.endsWith(".enabled"))};
    }
    const {top, groups, rawHtml} = groupFields(read.fields);
    const panel = $("#config-panel");

    let html = "";
    if (read.saveNote) {
        html += `<div class="save-note">📌 ${esc(read.saveNote)}</div>`;
    }
    if (read.skipped && read.skipped.length) {
        html += `<div class="skipped-tip">⛔ 以下部分为源码函数/类型定义/预设，后台不做修改，请到源码文件修改：<br>${read.skipped
            .map((s) => `<span class="st-key">${esc(s.keyPath)}</span>：${esc(s.reason)}`)
            .join("<br>")}</div>`;
    }
    if (rawHtml) {
        html += `<div class="form-row">
      <div class="row-head"><label>附属 HTML 内容（整文件编辑）</label><span class="kpath">${esc(rawHtml.keyPath)}</span></div>
      <textarea class="body-editor" data-cfg-rawhtml style="min-height:280px;font-family:Consolas,monospace;font-size:13px;">${esc(rawHtml.value)}</textarea>
    </div>`;
    }

    html += `<div class="form" id="config-form">`;
    for (const f of top) {
        if (f.keyPath === "protectedRoutes") {
            html += accessPageEditor(f);
        } else if (Array.isArray(f.value)) {
            const allObj = f.value.length > 0 && f.value.every((v) => v && typeof v === "object");
            html += allObj ? configObjArrayEditor(f) : configArrayEditor(f);
        } else {
            html += configFieldRow(f);
        }
    }
    for (const [gname, g] of groups) {
        const hasNested = g.nested.length > 0;
        const hasElems = g.elems.size > 0;
        if (!hasNested && !hasElems) continue;
        let inner = "";
        for (const f of g.nested) {
            if (f.keyPath === "protectedRoutes") {
                inner += accessPageEditor(f);
            } else if (Array.isArray(f.value)) {
                const allObj = f.value.length > 0 && f.value.every((v) => v && typeof v === "object");
                inner += allObj ? configObjArrayEditor(f) : configArrayEditor(f);
            } else {
                inner += configFieldRow(f);
            }
        }
        for (const [elemKey, info] of g.elems) {
            const rows = info.entries
                .map((f) => configFieldRow(f, cfgLabelZh(f.keyPath.slice(f.keyPath.lastIndexOf("]") + 1))))
                .join("");
            const quick = isSidebarComponentElem(elemKey) ? sideQuickControl(elemKey, info) : "";
            const addField = isSidebarComponentElem(elemKey) ? sideAddFieldRow(elemKey) : "";
            inner += `<div class="panel panel-sub collapsed" data-elem-panel="${esc(elemKey)}">
        <div class="panel-head" data-toggle><span class="p-title">🧩 ${esc(elemLabelZh(elemKey, info.entries))}</span><span class="p-meta">${esc(elemKey)}</span><span class="p-arrow">▶</span></div>
        <div class="panel-body">${quick}${rows}${addField}</div>
      </div>`;
        }
        html += `<div class="panel collapsed">
      <div class="panel-head" data-toggle>
        <span class="p-title">📦 ${esc(cfgLabelZh(gname))}</span>
        <span class="p-meta">${g.nested.length + [...g.elems.values()].reduce((s, e) => s + e.entries.length, 0)} 个字段</span>
        <span class="p-arrow">▶</span>
      </div>
      <div class="panel-body">${inner}</div>
    </div>`;
    }
    html += `</div>`;

    html += `<div class="config-savebar">
    <button class="btn btn-primary" id="btn-config-save-inline">💾 保存全部变更</button>
    <span class="sb-count" id="config-changed-count">暂无变更</span>
  </div>`;

    panel.innerHTML = html;

    // 访问口令页面勾选绑定
    bindAccessPageEditor(panel);

    // 折叠面板
    panel.querySelectorAll("[data-toggle]").forEach((h) =>
        (h.onclick = () => h.closest(".panel").classList.toggle("collapsed")),
    );

    // 标量字段变更收集
    panel.querySelectorAll("[data-cfg]").forEach((el) => {
        const keyPath = el.dataset.cfg;
        const orig = read.fields.find((f) => f.keyPath === keyPath);
        const record = () => {
            let v;
            if (el.type === "checkbox") v = el.checked;
            else if (el.type === "number") {
                // 配置为 TS 类型约束，数字字段无法写成 null/空串：留空即视为保持原值
                if (el.value === "") {
                    state.changes.delete(keyPath);
                    refreshConfigSaveCount();
                    return;
                }
                v = Number(el.value);
            } else v = el.value;
            if (orig && v === orig.value) state.changes.delete(keyPath);
            else state.changes.set(keyPath, {value: v, hasQuote: orig?.hasQuote});
            refreshConfigSaveCount();
        };
        el.addEventListener("change", record);
        el.addEventListener("input", () => {
            if (el.type === "text" || el.type === "number") record();
        });
    });

    // __raw_html 变更收集
    const rawEl = panel.querySelector("[data-cfg-rawhtml]");
    if (rawEl) {
        const record = () => state.changes.set("__raw_html", {value: rawEl.value, hasQuote: false});
        rawEl.addEventListener("input", record);
    }

    // 数组编辑器
    bindConfigArrayEditor(panel);
    bindConfigObjArray(panel);
    bindSideAddField(panel);
    bindSideQuick(panel);

    $("#btn-config-save-inline").onclick = saveTarget;
    refreshConfigSaveCount();
}

function refreshConfigSaveCount() {
    const el = $("#config-changed-count");
    if (!el) return;
    const n = state.changes.size;
    el.textContent = n === 0 ? "暂无变更" : `已修改 ${n} 项（未保存）`;
}

async function saveTarget() {
    const changes = [...state.changes.entries()].map(([keyPath, c]) => ({
        keyPath,
        value: c.value,
        hasQuote: c.hasQuote,
    }));
    if (!changes.length) {
        toast("没有需要保存的变更", "");
        return;
    }
    try {
        const data = await api(`/api/config/${state.target.targetId}`, {method: "POST", body: {changes}});
        const note = data.note ? `；${data.note}` : "";
        toast(`已保存 ${data.saved} 项变更${note}`, "ok");
        state.changes.clear();
        await selectTarget(state.target.targetId);
    } catch (err) {
        toast(err.message, "err");
    }
}

/* ─────────── 未选择模块/配置时：渲染 read.md 或 read.html 欢迎内容 ─────────── */
function mdEscape(s) {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** 行内语法：行内代码 / 加粗 / 斜体 / 图片 / 链接 */
function mdInline(s) {
    let t = s;
    t = t.replace(/`([^`\n]+)`/g, (_, c) => `<code>${mdEscape(c)}</code>`);
    t = t.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
    t = t.replace(/__([^_\n]+)__/g, "<strong>$1</strong>");
    t = t.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
    t = t.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
    return t;
}

/** 轻量 Markdown 渲染：标题 / 分隔线 / 引用 / 列表 / 代码块 / 段落 */
function renderMarkdown(md) {
    const codeBlocks = [];
    let text = String(md ?? "").replace(/\r\n/g, "\n").trim() + "\n";
    // 先整体提取围栏代码块，避免内部内容被当作正文解析
    text = text.replace(/```(\w*)\n([\s\S]*?)```/g, (_m, lang, code) => {
        const idx = codeBlocks.length;
        codeBlocks.push(
            `<pre><code class="lang-${mdEscape(lang)}">${mdEscape(code.replace(/\n$/, ""))}</code></pre>`,
        );
        return `\u0000${idx}\u0000`;
    });
    const lines = text.split("\n");
    const out = [];
    let para = [];
    let list = null; // { ordered, items }
    const flushPara = () => {
        if (para.length) {
            out.push(`<p>${mdInline(para.join(" "))}</p>`);
            para = [];
        }
    };
    const flushList = () => {
        if (list) {
            const tag = list.ordered ? "ol" : "ul";
            out.push(`<${tag}>${list.items.map((li) => `<li>${mdInline(li)}</li>`).join("")}</${tag}>`);
            list = null;
        }
    };
    for (const raw of lines) {
        const line = raw.trim();
        const codeHit = /^\u0000(\d+)\u0000$/.exec(line);
        if (codeHit) {
            flushPara();
            flushList();
            out.push(codeBlocks[Number(codeHit[1])]);
            continue;
        }
        if (line === "") {
            flushPara();
            flushList();
            continue;
        }
        const h = /^(#{1,6})\s+(.*)$/.exec(line);
        if (h) {
            flushPara();
            flushList();
            out.push(`<h${h[1].length}>${mdInline(h[2])}</h${h[1].length}>`);
            continue;
        }
        if (/^(-{3,}|\*{3,})$/.test(line)) {
            flushPara();
            flushList();
            out.push("<hr />");
            continue;
        }
        if (line.startsWith(">")) {
            flushPara();
            flushList();
            out.push(`<blockquote>${mdInline(line.replace(/^>\s?/, ""))}</blockquote>`);
            continue;
        }
        const ul = /^[-*+]\s+(.*)$/.exec(line);
        if (ul) {
            flushPara();
            if (!list || list.ordered) {
                flushList();
                list = {ordered: false, items: []};
            }
            list.items.push(ul[1]);
            continue;
        }
        const ol = /^\d+\.\s+(.*)$/.exec(line);
        if (ol) {
            flushPara();
            if (!list || !list.ordered) {
                flushList();
                list = {ordered: true, items: []};
            }
            list.items.push(ol[1]);
            continue;
        }
        flushList();
        para.push(line);
    }
    flushPara();
    flushList();
    return out.join("\n");
}

/**
 * 面板欢迎内容：优先渲染 admin/public/read.md，其次 read.html；
 * - read.md 由内置渲染器生成受控 HTML，直接注入
 * - read.html 通过 iframe 独立加载，其内部 <style>/<script> 仅作用于该文件，不会污染后台全局
 * 两者都不存在则保持空白。文件由你自己编辑。
 */
async function renderWelcome(container) {
    try {
        const mdRes = await fetch("/admin/read.md", {cache: "no-store"});
        if (mdRes.ok) {
            container.innerHTML = `<div class="welcome">${renderMarkdown(await mdRes.text())}</div>`;
            return;
        }
    } catch {
        /* 忽略：继续尝试 html */
    }
    try {
        const htmlRes = await fetch("/admin/read.html", {cache: "no-store"});
        if (htmlRes.ok) {
            container.innerHTML = "";
            const frame = document.createElement("iframe");
            frame.className = "welcome-frame";
            frame.setAttribute("title", "欢迎内容");
            frame.src = "/admin/read.html";
            container.appendChild(frame);
            // 高度自适应：加载完成后按内容高度撑开，避免出现内部滚动条
            frame.onload = () => {
                try {
                    const doc = frame.contentDocument;
                    if (doc) frame.style.height = `${doc.documentElement.scrollHeight}px`;
                } catch {
                    /* 跨域不可读时保持默认高度 */
                }
            };
        }
    } catch {
        /* 忽略：文件不存在时留空 */
    }
}

/* ─────────── 初始化 ─────────── */
function initMain() {
    loadModules().catch((e) => toast(e.message, "err"));
    loadTargets().catch((e) => toast(e.message, "err"));
    renderWelcome($("#content-panel"));
    renderWelcome($("#config-panel"));
}

function init() {
    // 登录
    $("#login-form").addEventListener("submit", async (e) => {
        e.preventDefault();
        const pw = $("#login-password").value;
        try {
            await doLogin(pw);
            $("#login-password").value = "";
        } catch (err) {
            $("#login-hint").textContent = err.message;
        }
    });

    // Tab 切换
    $$(".appbar-tabs a[data-tab]").forEach((a) => (a.onclick = (e) => {
        e.preventDefault();
        switchTab(a.dataset.tab);
    }));

    // 退出
    $("#btn-logout").onclick = (e) => {
        e.preventDefault();
        logout("已退出登录");
    };

    // 博客地址（「预览」按钮跳转用），保存到 localStorage 覆盖服务端默认值
    $("#blog-base-input").value = state.blogBase || "";
    $("#btn-blog-base").onclick = () => {
        const v = $("#blog-base-input").value.trim().replace(/\/+$/, "");
        if (!/^https?:\/\//i.test(v)) {
            toast("请输入以 http:// 或 https:// 开头的博客地址", "err");
            return;
        }
        localStorage.setItem("blog_base", v);
        state.blogBase = v;
        toast("博客地址已保存 ✓");
    };

    // 弹窗关闭
    $("#modal-close").onclick = closeModal;
    $("#modal-mask").addEventListener("click", (e) => {
        if (e.target === $("#modal-mask")) closeModal();
    });

    // 内容面板按钮
    $("#btn-create").onclick = () => openCreate();
    $("#btn-backups").onclick = openBackups;
    $("#btn-save-config").onclick = saveTarget;

    // 恢复登录态
    try {
        const saved = JSON.parse(localStorage.getItem("blog_admin_token") || "null");
        if (saved && saved.token && saved.expiresAt && new Date(saved.expiresAt).getTime() > Date.now()) {
            state.token = saved.token;
            state.blogBase = localStorage.getItem("blog_base") || "";
            showMain();
            initMain();
            return;
        }
    } catch { /* 忽略损坏的 token */
    }
    localStorage.removeItem("blog_admin_token");
    showLogin();
}

/** 从 /api/health 获取博客站点地址（预览按钮用），允许 localStorage 覆盖 */
async function loadBlogBase() {
    try {
        const r = await fetch("/api/health");
        const d = await r.json();
        if (d.blogBaseUrl) state.blogBase = localStorage.getItem("blog_base") || d.blogBaseUrl;
    } catch { /* 使用默认值 */
    }
    if (!state.blogBase) state.blogBase = "http://localhost:4321";
    const input = $("#blog-base-input");
    if (input) input.value = state.blogBase;
}

document.addEventListener("DOMContentLoaded", () => {
    init();
    loadBlogBase();
});
