/* =====================================================================
   ROBOTRONIX CLUB — UNIFIED DATA ADAPTER
   Automatically uses Supabase DB + Storage when configured in
   club-config.js (for Vercel), or local server.py APIs locally.
   ===================================================================== */

import { CLUB_CONFIG } from "./club-config.js";

const SUPABASE_URL = String(CLUB_CONFIG.supabaseUrl || "").replace(/\/+$/, "");
const SUPABASE_KEY = String(CLUB_CONFIG.supabaseAnonKey || "").trim();
const BUCKET = String(CLUB_CONFIG.storageBucket || "club-media").trim();
const TOKEN_STORAGE_KEY = "rbx_sb_session";

let LOCAL_CSRF_TOKEN = "";

export function isSupabaseMode() {
    return Boolean(SUPABASE_URL && SUPABASE_KEY);
}

function getStoredSbSession() {
    try {
        const raw = sessionStorage.getItem(TOKEN_STORAGE_KEY);
        return raw ? JSON.parse(raw) : null;
    } catch {
        return null;
    }
}

function setStoredSbSession(session) {
    try {
        if (session) sessionStorage.setItem(TOKEN_STORAGE_KEY, JSON.stringify(session));
        else sessionStorage.removeItem(TOKEN_STORAGE_KEY);
    } catch {
        // ignore storage errors
    }
}

function sbHeaders(accessToken = "", extra = {}) {
    const headers = {
        apikey: SUPABASE_KEY,
        ...extra
    };
    const bearer = accessToken || (SUPABASE_KEY.startsWith("eyJ") ? SUPABASE_KEY : "");
    if (bearer) {
        headers.Authorization = `Bearer ${bearer}`;
    }
    return headers;
}

async function sbFetch(path, options = {}, accessToken = "") {
    const res = await fetch(`${SUPABASE_URL}${path}`, {
        ...options,
        headers: sbHeaders(accessToken, options.headers || {})
    });
    if (res.status === 204) return null;
    const text = await res.text();
    let json = null;
    try {
        json = text ? JSON.parse(text) : null;
    } catch {
        json = null;
    }
    if (!res.ok) {
        const msg = json?.error_description || json?.msg || json?.message || json?.error || `Database error (${res.status})`;
        throw new Error(msg);
    }
    return json;
}

async function ensureValidAccessToken() {
    const stored = getStoredSbSession();
    if (!stored?.access_token) {
        throw new Error("Session expired. Sign in again.");
    }
    const nowSec = Math.floor(Date.now() / 1000);
    if (stored.expires_at && stored.refresh_token && nowSec >= stored.expires_at - 60) {
        try {
            const refreshed = await sbFetch("/auth/v1/token?grant_type=refresh_token", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ refresh_token: stored.refresh_token })
            });
            const nextSession = {
                access_token: refreshed.access_token,
                refresh_token: refreshed.refresh_token || stored.refresh_token,
                expires_at: refreshed.expires_at || (nowSec + (refreshed.expires_in || 3600)),
                user: refreshed.user?.email || stored.user
            };
            setStoredSbSession(nextSession);
            return nextSession.access_token;
        } catch {
            setStoredSbSession(null);
            throw new Error("Session expired. Sign in again.");
        }
    }
    return stored.access_token;
}

async function localFetch(url, options = {}) {
    const headers = new Headers(options.headers || {});
    if (LOCAL_CSRF_TOKEN && options.method && options.method !== "GET") {
        headers.set("X-CSRF-Token", LOCAL_CSRF_TOKEN);
    }
    const res = await fetch(url, {
        credentials: "same-origin",
        ...options,
        headers
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
}

function dataUrlToBlob(dataUrl) {
    const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ""));
    if (!match) throw new Error("Only JPG, PNG, or WebP images are supported");
    const mime = match[1];
    const bin = atob(match[2]);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const ext = mime === "image/png" ? "png" : mime === "image/webp" ? "webp" : "jpg";
    return { blob: new Blob([bytes], { type: mime }), mime, ext };
}

function randomId() {
    if (crypto.randomUUID) return crypto.randomUUID().replace(/-/g, "").slice(0, 16);
    return Math.random().toString(36).slice(2, 12) + Date.now().toString(36);
}

/* =====================================================================
   PUBLIC READERS
   ===================================================================== */
export async function fetchTeamData() {
    if (isSupabaseMode()) {
        try {
            const rows = await sbFetch("/rest/v1/club_state?key=eq.team&select=value");
            if (Array.isArray(rows) && rows[0]?.value && Array.isArray(rows[0].value)) {
                return rows[0].value;
            }
        } catch {
            // fallback to bundled data.json if DB hasn't been seeded yet
        }
    }
    try {
        const res = await fetch(`data.json?t=${Date.now()}`);
        if (!res.ok) return [];
        const json = await res.json();
        return Array.isArray(json) ? json : [];
    } catch {
        return [];
    }
}

export async function fetchGalleryData() {
    if (isSupabaseMode()) {
        try {
            const rows = await sbFetch("/rest/v1/gallery_photos?select=id,title,event,date,caption,url,storage_path&order=created_at.desc");
            if (Array.isArray(rows) && rows.length) return rows;
        } catch {
            // fallback to bundled gallery.json if DB empty/unreachable
        }
    }
    const endpoints = isSupabaseMode()
        ? [`gallery.json?t=${Date.now()}`]
        : [`/api/gallery?t=${Date.now()}`, `gallery.json?t=${Date.now()}`];
    for (const endpoint of endpoints) {
        try {
            const res = await fetch(endpoint);
            if (!res.ok) continue;
            const json = await res.json();
            if (Array.isArray(json)) return json;
        } catch {
            // try next
        }
    }
    return [];
}

/* =====================================================================
   AUTH & SESSION
   ===================================================================== */
export async function getSession() {
    if (isSupabaseMode()) {
        const stored = getStoredSbSession();
        if (!stored?.access_token) return { authenticated: false, mode: "supabase" };
        try {
            const token = await ensureValidAccessToken();
            const user = await sbFetch("/auth/v1/user", { method: "GET" }, token);
            return { authenticated: true, user: user?.email || "admin", mode: "supabase" };
        } catch {
            setStoredSbSession(null);
            return { authenticated: false, mode: "supabase" };
        }
    }
    const res = await localFetch("/api/session");
    LOCAL_CSRF_TOKEN = res.csrfToken || "";
    return { authenticated: Boolean(res.authenticated), user: res.user || "admin", mode: "local" };
}

export async function signIn(identifier, password) {
    if (isSupabaseMode()) {
        const res = await sbFetch("/auth/v1/token?grant_type=password", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ email: identifier, password })
        });
        const nowSec = Math.floor(Date.now() / 1000);
        setStoredSbSession({
            access_token: res.access_token,
            refresh_token: res.refresh_token || "",
            expires_at: res.expires_at || (nowSec + (res.expires_in || 3600)),
            user: res.user?.email || identifier
        });
        return { ok: true, user: res.user?.email || identifier };
    }
    const res = await localFetch("/api/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: identifier, password })
    });
    LOCAL_CSRF_TOKEN = res.csrfToken || "";
    return { ok: true, user: res.user || identifier };
}

export async function signOut() {
    if (isSupabaseMode()) {
        const stored = getStoredSbSession();
        if (stored?.access_token) {
            await sbFetch("/auth/v1/logout", { method: "POST" }, stored.access_token).catch(() => { });
        }
        setStoredSbSession(null);
        return;
    }
    await localFetch("/api/logout", { method: "POST" }).catch(() => { });
    LOCAL_CSRF_TOKEN = "";
}

export async function changePassword(currentPassword, newPassword) {
    if (isSupabaseMode()) {
        const token = await ensureValidAccessToken();
        await sbFetch("/auth/v1/user", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ password: newPassword })
        }, token);
        return;
    }
    await localFetch("/api/change-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ currentPassword, newPassword })
    });
}

/* =====================================================================
   STORAGE & DATABASE MUTATIONS
   ===================================================================== */
async function uploadBlobToSupabase(folder, dataUrl, accessToken) {
    const { blob, mime, ext } = dataUrlToBlob(dataUrl);
    const id = randomId();
    const storagePath = `${folder}/${id}.${ext}`;
    const res = await fetch(`${SUPABASE_URL}/storage/v1/object/${BUCKET}/${storagePath}`, {
        method: "POST",
        headers: sbHeaders(accessToken, {
            "Content-Type": mime
        }),
        body: blob
    });
    if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(`Storage: ${err.message || err.error || `Upload failed (${res.status})`}`);
    }
    const publicUrl = `${SUPABASE_URL}/storage/v1/object/public/${BUCKET}/${storagePath}`;
    return { id, storagePath, publicUrl };
}

async function deleteSupabaseStorageObject(storagePath, accessToken) {
    if (!storagePath) return;
    await fetch(`${SUPABASE_URL}/storage/v1/object/${BUCKET}/${storagePath}`, {
        method: "DELETE",
        headers: sbHeaders(accessToken)
    }).catch(() => { });
}

export async function uploadGalleryPhoto({ event, title, date, caption, filename, dataUrl }) {
    if (isSupabaseMode()) {
        const token = await ensureValidAccessToken();
        const { id, storagePath, publicUrl } = await uploadBlobToSupabase("gallery", dataUrl, token);
        const record = {
            id,
            title: title || "Club Event Photo",
            event,
            date: date || "",
            caption: caption || "",
            url: publicUrl,
            storage_path: storagePath
        };
        try {
            await sbFetch("/rest/v1/gallery_photos", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Prefer: "return=representation"
                },
                body: JSON.stringify(record)
            }, token);
        } catch (err) {
            await deleteSupabaseStorageObject(storagePath, token);
            throw new Error(`Database: ${err.message}`);
        }
        return record;
    }

    const res = await localFetch("/api/gallery/upload", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ event, title, date, caption, filename, dataUrl })
    });
    return res.photo;
}

export async function deleteGalleryPhoto(item) {
    if (isSupabaseMode()) {
        const token = await ensureValidAccessToken();
        await sbFetch(`/rest/v1/gallery_photos?id=eq.${encodeURIComponent(item.id)}`, {
            method: "DELETE"
        }, token);
        await deleteSupabaseStorageObject(item.storage_path, token);
        return;
    }
    await localFetch(`/api/gallery?id=${encodeURIComponent(item.id)}`, { method: "DELETE" });
}

export async function saveTeamData(teamData) {
    if (isSupabaseMode()) {
        const token = await ensureValidAccessToken();
        await sbFetch("/rest/v1/club_state", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Prefer: "resolution=merge-duplicates"
            },
            body: JSON.stringify({ key: "team", value: teamData })
        }, token);
        return;
    }
    await localFetch("/api/team", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(teamData)
    });
}

export async function uploadTeamPhoto({ headIndex, memberIndex, teamData, dataUrl }) {
    if (isSupabaseMode()) {
        const token = await ensureValidAccessToken();
        const target = memberIndex === null ? teamData[headIndex] : teamData[headIndex].members[memberIndex];
        const prevImg = target?.img || "";
        const prevPath = target?.storagePath || "";
        const { storagePath, publicUrl } = await uploadBlobToSupabase("team", dataUrl, token);

        target.img = publicUrl;
        target.storagePath = storagePath;
        try {
            await saveTeamData(teamData);
        } catch (err) {
            target.img = prevImg;
            target.storagePath = prevPath;
            await deleteSupabaseStorageObject(storagePath, token);
            throw new Error(`Database: ${err.message}`);
        }
        if (prevPath) await deleteSupabaseStorageObject(prevPath, token);
        return publicUrl;
    }
    const res = await localFetch("/api/team/upload-photo", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ headIndex, memberIndex, dataUrl })
    });
    return res.img;
}

export async function removeTeamPhoto({ headIndex, memberIndex, teamData }) {
    if (isSupabaseMode()) {
        const token = await ensureValidAccessToken();
        const target = memberIndex === null ? teamData[headIndex] : teamData[headIndex].members[memberIndex];
        const prevImg = target?.img || "";
        const prevPath = target?.storagePath || "";
        target.img = "";
        target.storagePath = "";
        try {
            await saveTeamData(teamData);
        } catch (err) {
            target.img = prevImg;
            target.storagePath = prevPath;
            throw new Error(`Database: ${err.message}`);
        }
        if (prevPath) await deleteSupabaseStorageObject(prevPath, token);
        return;
    }
    const qs = new URLSearchParams({ headIndex: String(headIndex) });
    if (memberIndex !== null) qs.set("memberIndex", String(memberIndex));
    await localFetch(`/api/team/photo?${qs.toString()}`, { method: "DELETE" });
}