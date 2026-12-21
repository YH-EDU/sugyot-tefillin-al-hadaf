/* Shared YH-EDU accounts + aids. Copy this file unchanged into every site.
   Site id comes from window.YH_SITE ('tefillin' | 'kiddushin' | 'berakhot').
   Writes (profile, aids, storage, migration) are only for an owner account.
   Either owner may delete any aid, using that aid's real document path.
   Every signed-in Google user can read aids via collectionGroup('aids'). */
(function (global) {
  var OWNER_EMAILS = ["yosefyotam@gmail.com", "1003870383@jerschools.org.il"];
  // TODO: Later, optionally add a stronger custom password / additional sign-in step on top of Google sign-in. Not urgent.
  var SITES = { tefillin: 1, kiddushin: 1, berakhot: 1 };
  var TYPES = { youtube: 1, link: 1, lomda: 1, quote: 1, html: 1, pages: 1, video: 1, file: 1, "lomda-zip": 1 };
  var HTML_MAX = 700 * 1024;
  var TEXT_MAX = 20000;
  var LOCAL_DB = "yh-local-aids";
  var LOCAL_STORE = "files";
  var SDK = "https://www.gstatic.com/firebasejs/11.6.0/";

  var offlineMode = false;
  var current = null;
  var auth = null;
  var db = null;
  var storage = null;
  var fb = null;
  var adminCache = { uid: "", value: false };
  var aidPaths = {};
  var indexToasted = false;
  var readySettled = false;
  var readyResolve;
  var readyPromise = new Promise(function (resolve) { readyResolve = resolve; });

  function markReady() {
    if (readySettled) return;
    readySettled = true;
    readyResolve();
  }
  function toast(msg) {
    try { if (typeof global.showToast === "function") global.showToast(msg); } catch (e) {}
  }
  function storageOn() { return global.YH_STORAGE_ENABLED === true; }
  function useEmu() {
    try { return new URLSearchParams(global.location.search).get("emu") === "1"; } catch (e) { return false; }
  }
  function showOfflineBanner() {
    if (!global.document || global.document.getElementById("yhOfflineBanner")) return;
    var bar = global.document.createElement("div");
    bar.id = "yhOfflineBanner";
    bar.setAttribute("role", "status");
    bar.textContent = "מצב לא מקוון";
    bar.style.cssText = "position:fixed;top:0;left:0;right:0;z-index:220;background:#5a4718;color:#fff8dc;text-align:center;font:700 15px/1.4 'Frank Ruhl Libre',Georgia,serif;padding:8px 12px;";
    (global.document.body || global.document.documentElement).appendChild(bar);
  }
  function failOffline() {
    offlineMode = true;
    showOfflineBanner();
    markReady();
  }
  function isOwner() {
    if (!current || current.emailVerified !== true) return false;
    var email = String(current.email || "").toLowerCase();
    for (var i = 0; i < OWNER_EMAILS.length; i++) {
      if (email === OWNER_EMAILS[i]) return true;
    }
    return false;
  }
  function rememberAidPath(id, path) {
    if (id && path) aidPaths[String(id)] = path;
  }

  function photoOf(u) {
    if (!u) return "";
    if (u.photoURL) return u.photoURL;
    var list = u.providerData || [];
    for (var i = 0; i < list.length; i++) {
      if (list[i] && list[i].photoURL) return list[i].photoURL;
    }
    return "";
  }
  function user() {
    if (!current) return null;
    return { uid: current.uid, name: current.displayName || "", email: current.email || "", photoURL: photoOf(current) };
  }
  function lsGet(key) {
    try { return global.localStorage.getItem(key); } catch (e) { return null; }
  }
  function lsSet(key, value) {
    try { global.localStorage.setItem(key, value); } catch (e) {}
  }
  function readJson(key) {
    try { return JSON.parse(lsGet(key) || "null"); } catch (e) { return null; }
  }
  function hiddenSet() {
    var uid = current && current.uid;
    if (!uid) return {};
    var list = readJson("yh-hidden-legacy:" + uid);
    var set = {};
    if (Array.isArray(list)) list.forEach(function (id) { if (id) set[id] = true; });
    return set;
  }
  function hideLegacy(id) {
    if (!current || !id) return;
    var key = "yh-hidden-legacy:" + current.uid;
    var list = readJson(key);
    if (!Array.isArray(list)) list = [];
    if (list.indexOf(id) < 0) list.push(id);
    lsSet(key, JSON.stringify(list));
  }
  function claimedNames() {
    var list = [];
    if (current) {
      var own = readJson("yh-claimed:" + current.uid);
      if (Array.isArray(own)) list = list.concat(own);
    }
    var shared = readJson("yh-claimed-browser");
    if (Array.isArray(shared)) list = list.concat(shared);
    return list;
  }
  function pageFile(n) {
    var s = String(n);
    if (s.length < 2) s = "0" + s;
    return "p" + s + ".jpg";
  }
  function safeFileName(name) {
    var base = String(name || "file").split(/[/\\]/).pop();
    base = base.replace(/[^\w.\-\u0590-\u05FF ]+/g, "_").replace(/\s+/g, " ").trim().slice(0, 80);
    return base || "file";
  }
  function utf8Size(text) {
    try { return new TextEncoder().encode(String(text || "")).length; } catch (e) { return String(text || "").length; }
  }
  function isHtmlFile(file) {
    var type = String((file && file.type) || "").toLowerCase();
    var name = String((file && file.name) || "").toLowerCase();
    return type === "text/html" || /\.html?$/.test(name);
  }
  function readText(file) {
    return file.arrayBuffer().then(function (buf) { return new TextDecoder("utf-8").decode(buf); });
  }
  function defaultRole(type) {
    if (type === "youtube" || type === "video") return "סרטונים";
    if (type === "lomda" || type === "lomda-zip") return "לומדות";
    return "עזרים";
  }
  function defaultKind(type) {
    if (type === "youtube" || type === "video") return "סרטון";
    if (type === "quote") return "ציטוט";
    if (type === "link") return "קישור לאתר";
    if (type === "lomda" || type === "lomda-zip") return "לומדה";
    if (type === "html") return "עזר אינטראקטיבי";
    return "דף עבודה";
  }
  function numOrNull(value) {
    if (value == null || value === "") return null;
    var n = Number(value);
    return isNaN(n) ? null : n;
  }

  function fileToPages(file, opts) {
    var type = (file.type || "").toLowerCase();
    var name = (file.name || "").toLowerCase();
    if (type.indexOf("image/") === 0) {
      return file.arrayBuffer().then(function (buf) {
        return { type: "pages", pages: [new Blob([buf], { type: file.type || "image/jpeg" })], fileBlob: new Blob([buf], { type: file.type }) };
      });
    }
    if (type.indexOf("video/") === 0 || /\.(mp4|webm|mov|m4v)$/.test(name)) {
      return file.arrayBuffer().then(function (buf) {
        return { type: "video", pages: [], fileBlob: new Blob([buf], { type: file.type || "video/mp4" }) };
      });
    }
    if (type.indexOf("pdf") !== -1 || name.slice(-4) === ".pdf") {
      if (!global.pdfjsLib) {
        return file.arrayBuffer().then(function (buf) {
          return { type: "file", pages: [], fileBlob: new Blob([buf], { type: "application/pdf" }) };
        });
      }
      return file.arrayBuffer().then(function (buf) {
        var copy = buf.slice(0);
        return global.pdfjsLib.getDocument({ data: buf }).promise.then(function (doc) {
          var jobs = [];
          for (var i = 1; i <= Math.min(doc.numPages, 20); i++) {
            jobs.push(doc.getPage(i).then(function (page) {
              var viewport = page.getViewport({ scale: 1.6 });
              var canvas = global.document.createElement("canvas");
              canvas.width = viewport.width;
              canvas.height = viewport.height;
              return page.render({ canvasContext: canvas.getContext("2d"), viewport: viewport }).promise.then(function () {
                return new Promise(function (resolve) {
                  canvas.toBlob(function (blob) { resolve(blob); }, "image/jpeg", 0.86);
                });
              });
            }));
          }
          return Promise.all(jobs).then(function (pages) {
            return { type: "pages", pages: pages.filter(Boolean), fileBlob: new Blob([copy], { type: "application/pdf" }) };
          });
        });
      });
    }
    if (opts && opts.lomda) {
      return file.arrayBuffer().then(function (buf) {
        var typ = file.type || "application/octet-stream";
        var zip = typ.indexOf("zip") !== -1 || /\.zip$/i.test(name);
        return { type: zip ? "lomda-zip" : "lomda", pages: [], fileBlob: new Blob([buf], { type: typ }) };
      });
    }
    return Promise.reject(new Error("type"));
  }

  function inferType(row, parsed) {
    if (row.kind === "לומדה") return parsed && parsed.type === "lomda-zip" ? "lomda-zip" : "lomda";
    if (parsed && parsed.type === "video") return "video";
    if (parsed && parsed.type === "pages") return "pages";
    if (parsed && parsed.type === "lomda") return "lomda";
    if (parsed && parsed.type === "lomda-zip") return "lomda-zip";
    if (row.type && TYPES[row.type]) return row.type;
    return (parsed && parsed.type) || "file";
  }
  function blobToFile(blob, name) {
    if (!blob) return null;
    if (typeof File === "function" && !(blob instanceof File)) {
      try { return new File([blob], name || "file", { type: blob.type || "application/octet-stream" }); } catch (e) {}
    }
    if (!blob.name) {
      try { blob.name = name || "file"; } catch (err) {}
    }
    return blob;
  }

  function openLocal() {
    return new Promise(function (resolve, reject) {
      var req = indexedDB.open(LOCAL_DB, 1);
      req.onupgradeneeded = function () {
        var base = req.result;
        if (!base.objectStoreNames.contains(LOCAL_STORE)) {
          var os = base.createObjectStore(LOCAL_STORE, { keyPath: "id" });
          os.createIndex("uid", "uid", { unique: false });
        }
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
  }
  function idbPut(rec) {
    return openLocal().then(function (base) {
      return new Promise(function (resolve, reject) {
        var tx = base.transaction(LOCAL_STORE, "readwrite");
        tx.objectStore(LOCAL_STORE).put(rec);
        tx.oncomplete = function () { base.close(); resolve(rec); };
        tx.onerror = function () { base.close(); reject(tx.error); };
      });
    });
  }
  function idbDelete(id) {
    return openLocal().then(function (base) {
      return new Promise(function (resolve) {
        var tx = base.transaction(LOCAL_STORE, "readwrite");
        tx.objectStore(LOCAL_STORE).delete(id);
        tx.oncomplete = function () { base.close(); resolve(); };
        tx.onerror = function () { base.close(); resolve(); };
      });
    }).catch(function () {});
  }
  function idbAll(uid) {
    return openLocal().then(function (base) {
      return new Promise(function (resolve) {
        var tx = base.transaction(LOCAL_STORE, "readonly");
        var store = tx.objectStore(LOCAL_STORE);
        var req = uid && store.indexNames.contains("uid") ? store.index("uid").getAll(uid) : store.getAll();
        req.onsuccess = function () { base.close(); resolve(req.result || []); };
        req.onerror = function () { base.close(); resolve([]); };
      });
    }).catch(function () { return []; });
  }
  function databaseExists(name) {
    if (!indexedDB || typeof indexedDB.databases !== "function") return Promise.resolve(false);
    return indexedDB.databases().then(function (list) {
      return (list || []).some(function (d) { return d && d.name === name; });
    }).catch(function () { return false; });
  }
  function readStore(dbName) {
    return databaseExists(dbName).then(function (ok) {
      if (!ok) return [];
      return new Promise(function (resolve) {
        var req = indexedDB.open(dbName);
        req.onsuccess = function () {
          var base = req.result;
          if (!base.objectStoreNames.contains("files")) { base.close(); resolve([]); return; }
          var tx = base.transaction("files", "readonly");
          var get = tx.objectStore("files").getAll();
          get.onsuccess = function () { base.close(); resolve(get.result || []); };
          get.onerror = function () { base.close(); resolve([]); };
        };
        req.onerror = function () { resolve([]); };
      });
    });
  }

  function classifySugya(sugya) {
    var site = global.YH_SITE || "tefillin";
    var sugyot = global.SUGYOT || {};
    if (sugya && Object.prototype.hasOwnProperty.call(sugyot, sugya)) {
      if (site === "tefillin" || site === "kiddushin") return site;
    }
    if (site === "kiddushin") return "tefillin";
    if (site === "tefillin") return "kiddushin";
    return site === "berakhot" ? "berakhot" : "kiddushin";
  }
  function rowSite(row, dbName) {
    if (dbName === "berakhot-teachers") return "berakhot";
    if (row && (row.site === "tefillin" || row.site === "kiddushin" || row.site === "berakhot")) return row.site;
    if (row && row.perek != null && !row.sugya) return "berakhot";
    return classifySugya(row && row.sugya);
  }
  function fileLike(row) {
    if (!row) return false;
    if (row.type === "youtube" || row.type === "link" || row.type === "quote") return false;
    if (row.type === "lomda" && row.url && !row.fileBlob) return false;
    if (row.type === "html" && row.html && !row.fileBlob) return false;
    if (row.fileBlob) return true;
    if (row.pages && row.pages.length && typeof row.pages[0] !== "string") return true;
    return row.type === "pages" || row.type === "video" || row.type === "file" || row.type === "lomda-zip" || row.type === "html";
  }
  function pushLegacy(list, seen, username, item) {
    username = String(username || "").trim();
    if (!username || !item) return;
    var legacyId = String(item.legacyId || item.id || "");
    var dedupe = legacyId || [item.site, item.type, item.youtubeId || "", item.url || "", item.text || "", item.name || ""].join("|");
    if (seen[username + "|" + dedupe]) return;
    seen[username + "|" + dedupe] = true;
    item.username = username;
    item.legacyId = legacyId;
    item.fileLike = fileLike(item);
    list.push(item);
  }
  function readLegacyItems() {
    var list = [];
    var seen = {};
    var names = {};
    function remember(username, name) {
      username = String(username || "").trim();
      if (!username) return;
      if (name && !names[username]) names[username] = name;
    }
    var tUsers = readJson("tefillin-users");
    var bUsers = readJson("berakhot-users");
    (Array.isArray(tUsers) ? tUsers : []).forEach(function (u) { remember(u && u.username, u && u.name); });
    (Array.isArray(bUsers) ? bUsers : []).forEach(function (u) { remember(u && u.username, u && u.name); });
    try {
      for (var i = 0; i < localStorage.length; i++) {
        var key = localStorage.key(i);
        if (!key) continue;
        var m = key.match(/^(tefillin|kiddushin)-(yt|quotes):(.+)$/);
        if (m) {
          var rows = readJson(key);
          if (!Array.isArray(rows)) continue;
          rows.forEach(function (row) {
            if (!row) return;
            pushLegacy(list, seen, m[3], {
              site: m[1],
              legacyId: row.id || "",
              type: row.type || (m[2] === "quotes" ? "quote" : (row.youtubeId ? "youtube" : "link")),
              role: row.role, kind: row.kind, name: row.name, sugya: row.sugya,
              perek: row.perek, mish: row.mish, url: row.url, youtubeId: row.youtubeId,
              text: row.text, html: row.html
            });
          });
          continue;
        }
        var b = key.match(/^berakhot-yt-(.+)$/);
        if (!b) continue;
        var brows = readJson(key);
        if (!Array.isArray(brows)) continue;
        brows.forEach(function (row) {
          if (!row) return;
          pushLegacy(list, seen, b[1], {
            site: "berakhot",
            legacyId: row.id || "",
            type: row.type || "youtube",
            role: row.role, kind: row.kind, name: row.name,
            perek: row.perek, mish: row.mish, sugya: row.sugya,
            url: row.url, youtubeId: row.youtubeId, text: row.text
          });
        });
      }
    } catch (e) {}
    return Promise.all([readStore("tefillin-teachers"), readStore("berakhot-teachers")]).then(function (packs) {
      [{ name: "tefillin-teachers", rows: packs[0] }, { name: "berakhot-teachers", rows: packs[1] }].forEach(function (pack) {
        (pack.rows || []).forEach(function (row) {
          if (!row || !row.username) return;
          remember(row.username, "");
          pushLegacy(list, seen, row.username, {
            site: rowSite(row, pack.name),
            legacyId: row.id || "",
            type: row.type,
            role: row.role, kind: row.kind, name: row.name,
            sugya: row.sugya, perek: row.perek, mish: row.mish,
            url: row.url, youtubeId: row.youtubeId, text: row.text, html: row.html,
            pages: row.pages, fileBlob: row.fileBlob
          });
        });
      });
      list.forEach(function (item) { item.displayName = names[item.username] || item.username; });
      return list;
    });
  }

  function matches(row, filter) {
    if (!filter) return true;
    if (filter.sugya && row.sugya !== filter.sugya) return false;
    if (filter.perek != null && filter.perek !== "" && Number(row.perek) !== Number(filter.perek)) return false;
    if (filter.mish != null && filter.mish !== "" && Number(row.mish) !== Number(filter.mish)) return false;
    return true;
  }
  function hydrateLocal(row) {
    var out = {
      id: row.id,
      site: row.site,
      sugya: row.sugya || "",
      perek: row.perek,
      mish: row.mish,
      type: row.type,
      role: row.role || defaultRole(row.type),
      kind: row.kind || defaultKind(row.type),
      name: row.name || "עזר",
      url: row.url || "",
      youtubeId: row.youtubeId || "",
      text: row.text || "",
      html: row.html || "",
      personal: true,
      browserOnly: true,
      legacyId: row.legacyId || "",
      username: row.uid || row.username || ""
    };
    if (row.pages && row.pages.length) {
      out.pages = row.pages.map(function (blob) {
        if (typeof blob === "string") return blob;
        if (blob instanceof Blob) return URL.createObjectURL(blob);
        return "";
      }).filter(Boolean);
    }
    if (row.fileBlob instanceof Blob) {
      out.fileBlob = row.fileBlob;
      out.file = URL.createObjectURL(row.fileBlob);
    }
    return out;
  }
  function fromDoc(snap) {
    var data = snap.data() || {};
    var parts = String(snap.ref.path || "").split("/");
    return {
      id: snap.id,
      site: data.site,
      sugya: data.sugya || "",
      perek: data.perek,
      mish: data.mish,
      type: data.type,
      role: data.role || "",
      kind: data.kind || "",
      name: data.name || "",
      url: data.url || "",
      youtubeId: data.youtubeId || "",
      text: data.text || "",
      html: data.html || "",
      storagePath: data.storagePath || "",
      contentType: data.contentType || "",
      size: data.size || 0,
      pageCount: data.pageCount || 0,
      legacyId: data.legacyId || "",
      personal: true,
      cloud: true,
      docPath: snap.ref.path,
      ownerUid: parts.length >= 2 ? parts[1] : ""
    };
  }

  /* In-memory caches: the cloud list per user+site and Storage download URLs.
     Cleared when this tab saves/deletes an aid, and when the signed-in user changes. */
  var cloudListCache = {};
  var cloudListInflight = {};
  var downloadUrlCache = {};
  var CLOUD_CACHE_MS = 120000;
  function clearAidCaches() { cloudListCache = {}; cloudListInflight = {}; downloadUrlCache = {}; }
  function cachedCloudList(key, loader) {
    var hit = cloudListCache[key];
    if (hit && Date.now() - hit.at < CLOUD_CACHE_MS) return Promise.resolve(hit.rows);
    if (cloudListInflight[key]) return cloudListInflight[key];
    var job = loader().then(function (rows) {
      if (cloudListInflight[key] === job) {
        if (rows) cloudListCache[key] = { at: Date.now(), rows: rows };
        delete cloudListInflight[key];
      }
      return rows;
    }, function (err) {
      if (cloudListInflight[key] === job) delete cloudListInflight[key];
      throw err;
    });
    cloudListInflight[key] = job;
    return job;
  }
  function cachedDownloadUrl(path, loader) {
    if (downloadUrlCache[path]) return downloadUrlCache[path];
    var job = loader().then(function (url) {
      if (!url) delete downloadUrlCache[path];
      return url;
    }, function (err) { delete downloadUrlCache[path]; throw err; });
    downloadUrlCache[path] = job;
    return job;
  }
  function wrapClear(name) {
    var orig = global.YHAccounts[name];
    if (typeof orig !== "function") return;
    global.YHAccounts[name] = function () {
      var out = orig.apply(this, arguments);
      if (out && typeof out.then === "function") return out.then(function (v) { clearAidCaches(); return v; }, function (e) { clearAidCaches(); throw e; });
      clearAidCaches();
      return out;
    };
  }

  function attachStorage(row) {
    if (!storageOn() || !storage || !fb || !row.storagePath) return Promise.resolve(row);
    var folder = row.storagePath.replace(/\/[^/]+$/, "");
    function urlOf(path) { return cachedDownloadUrl(path, function () { return fb.getDownloadURL(fb.ref(storage, path)); }); }
    if (row.type === "html" && !row.html) {
      return urlOf(row.storagePath).then(function (url) {
        return fetch(url).then(function (res) { return res.blob(); }).then(function (blob) {
          if ((blob.type || row.contentType || "").indexOf("html") !== -1) {
            return blob.text().then(function (html) { row.html = html; return row; });
          }
          row.fileBlob = blob;
          row.file = URL.createObjectURL(blob);
          return row;
        });
      }).catch(function () { return row; });
    }
    if (row.pageCount > 0 && (row.type === "pages" || row.type === "file")) {
      var pages = [];
      for (var i = 1; i <= row.pageCount; i++) pages.push(folder + "/" + pageFile(i));
      return Promise.all(pages.map(function (path) { return urlOf(path).catch(function () { return ""; }); })).then(function (urls) {
        row.pages = urls.filter(Boolean);
        return urlOf(row.storagePath).then(function (fileUrl) { row.file = fileUrl; return row; }).catch(function () { return row; });
      });
    }
    return urlOf(row.storagePath).then(function (url) { row.file = url; return row; }).catch(function () { return row; });
  }
  /* collectionGroup('aids') where site == X needs a collection-group index on `site`
     (fieldOverrides in firestore.indexes.json — not deployed from this repo):
     { "collectionGroup": "aids", "fieldPath": "site", "indexes": [
         { "order": "ASCENDING", "queryScope": "COLLECTION" },
         { "order": "DESCENDING", "queryScope": "COLLECTION" },
         { "arrayConfig": "CONTAINS", "queryScope": "COLLECTION" },
         { "order": "ASCENDING", "queryScope": "COLLECTION_GROUP" }
     ] } */
  function querySiteFresh(site) {
    var q = fb.query(fb.collectionGroup(db, "aids"), fb.where("site", "==", site));
    return fb.getDocs(q).catch(function (err) {
      if (isOwner() && !indexToasted && err && err.code === "failed-precondition") {
        indexToasted = true;
        toast("חסר אינדקס ב-Firestore לעזרים");
      }
      return null;
    });
  }
  function querySite(site) {
    var uid = current && current.uid;
    return cachedCloudList(uid + "|" + site, function () {
      return querySiteFresh(site).then(function (snap) {
        if (!snap) return null;
        var docs = [];
        snap.forEach(function (d) { docs.push(d); });
        return { forEach: function (cb) { docs.forEach(cb); } };
      });
    });
  }
  function localVisible(site, filter, allUsers) {
    var hidden = hiddenSet();
    var claimed = {};
    if (!allUsers) claimedNames().forEach(function (name) { claimed[name] = true; });
    var uid = current && current.uid;
    return Promise.all([
      uid || allUsers ? idbAll(allUsers ? null : uid) : Promise.resolve([]),
      (allUsers || isOwner()) ? readLegacyItems() : Promise.resolve([])
    ]).then(function (parts) {
      var rows = [];
      (parts[0] || []).forEach(function (rec) {
        if (!allUsers && uid && rec.uid !== uid) return;
        if (rec.site !== site || !matches(rec, filter) || hidden[rec.id]) return;
        rows.push(hydrateLocal(rec));
      });
      (parts[1] || []).forEach(function (item) {
        if (item.site !== site || !matches(item, filter)) return;
        if (!allUsers && !claimed[item.username]) return;
        if (item.legacyId && hidden[item.legacyId]) return;
        var view = hydrateLocal(item);
        view.id = item.legacyId || view.id;
        rows.push(view);
      });
      return rows;
    });
  }
  function listAids(site, filter) {
    if (!SITES[site]) return Promise.resolve([]);
    filter = filter || {};
    if (offlineMode || !db || !fb) return localVisible(site, filter, true);
    if (!current) return Promise.resolve([]);
    return querySite(site).then(function (snap) {
      var rows = [];
      if (snap) {
        snap.forEach(function (d) {
          var row = fromDoc(d);
          rememberAidPath(row.id, row.docPath);
          if (row.site !== site || !matches(row, filter)) return;
          rows.push(row);
        });
      }
      return Promise.all(rows.map(attachStorage)).then(function (ready) {
        if (!isOwner()) return ready;
        return localVisible(site, filter, false).then(function (local) {
          var legacyIds = {};
          ready.forEach(function (row) { if (row.legacyId) legacyIds[row.legacyId] = true; });
          local.forEach(function (row) {
            if (row.legacyId && legacyIds[row.legacyId]) return;
            if (ready.some(function (have) { return have.id === row.id; })) return;
            ready.push(row);
          });
          return ready;
        });
      });
    });
  }

  function buildData(site, row, extra) {
    var type = row.type;
    var data = {
      site: site,
      type: type,
      role: row.role || defaultRole(type),
      kind: row.kind || defaultKind(type),
      name: String(row.name || "עזר").slice(0, 200),
      updatedAt: fb.serverTimestamp(),
      createdAt: fb.serverTimestamp()
    };
    if (row.sugya) data.sugya = String(row.sugya);
    var perek = numOrNull(row.perek);
    var mish = numOrNull(row.mish);
    if (perek != null) data.perek = perek;
    if (mish != null) data.mish = mish;
    if (row.url) data.url = String(row.url);
    if (row.youtubeId) data.youtubeId = String(row.youtubeId);
    if (row.text) data.text = String(row.text);
    if (row.html) data.html = String(row.html);
    if (row.legacyId) data.legacyId = String(row.legacyId);
    if (extra) {
      Object.keys(extra).forEach(function (key) {
        if (extra[key] != null && extra[key] !== "") data[key] = extra[key];
      });
    }
    return data;
  }
  function viewFromWrite(id, data) {
    return {
      id: id,
      site: data.site,
      sugya: data.sugya || "",
      perek: data.perek,
      mish: data.mish,
      type: data.type,
      role: data.role,
      kind: data.kind,
      name: data.name,
      url: data.url || "",
      youtubeId: data.youtubeId || "",
      text: data.text || "",
      html: data.html || "",
      storagePath: data.storagePath || "",
      contentType: data.contentType || "",
      size: data.size || 0,
      pageCount: data.pageCount || 0,
      legacyId: data.legacyId || "",
      personal: true,
      cloud: true,
      docPath: "users/" + current.uid + "/aids/" + id,
      ownerUid: current.uid
    };
  }
  function assertCloud(site, row) {
    if (!SITES[site]) throw new Error("site");
    if (!row.type || !TYPES[row.type]) throw new Error("type");
    if (row.type === "quote" && String(row.text || "").length > TEXT_MAX) {
      toast("הטקסט ארוך מדי");
      throw new Error("text");
    }
    if (row.html && utf8Size(row.html) > HTML_MAX) throw new Error("html");
  }
  function writeCloud(site, row, extra, existingRef) {
    assertCloud(site, row);
    var ref = existingRef || fb.doc(fb.collection(db, "users", current.uid, "aids"));
    var data = buildData(site, row, extra);
    return fb.setDoc(ref, data).then(function () {
      var view = viewFromWrite(ref.id, data);
      view.docPath = ref.path || view.docPath;
      rememberAidPath(view.id, view.docPath);
      if (row.file) view.file = row.file;
      if (row.fileBlob) view.fileBlob = row.fileBlob;
      return view;
    });
  }
  function saveLocal(site, row, file) {
    var lomda = row.kind === "לומדה";
    var prep = file
      ? fileToPages(file, lomda ? { lomda: true } : null)
      : Promise.resolve({ type: row.type, pages: row.pages || [], fileBlob: row.fileBlob || null });
    return prep.then(function (parsed) {
      var type = inferType(row, parsed);
      var blob = (parsed && parsed.fileBlob) || row.fileBlob || null;
      var rec = {
        id: "local-" + Date.now() + "-" + Math.random().toString(36).slice(2, 7),
        uid: current.uid,
        site: site,
        sugya: row.sugya || "",
        perek: numOrNull(row.perek),
        mish: numOrNull(row.mish),
        type: type,
        role: row.role || defaultRole(type),
        kind: row.kind || defaultKind(type),
        name: row.name || (file && file.name) || "עזר",
        url: row.url || "",
        youtubeId: row.youtubeId || "",
        text: row.text || "",
        html: row.html || "",
        pages: (parsed.pages || []).filter(Boolean),
        fileBlob: blob,
        browserOnly: true,
        legacyId: row.legacyId || "",
        createdAt: Date.now()
      };
      return idbPut(rec).then(function () { return hydrateLocal(rec); });
    });
  }
  function htmlContentType(name, type) {
    if (/\.html?$/i.test(String(name || "")) && (!type || type === "application/octet-stream")) return "text/html";
    return type;
  }
  function htmlTyped(blob, name) {
    if (blob && /\.html?$/i.test(String(name || "")) && (!blob.type || blob.type === "application/octet-stream")) {
      try { return blob.slice(0, blob.size, "text/html"); } catch (e) {}
    }
    return blob;
  }
  // Firestore counts UTF-16 code units (max 700000); keep a margin.
  function htmlFitsDoc(html) {
    return utf8Size(html) <= HTML_MAX && String(html).length <= 690000;
  }

  function putStorage(site, row, blob, pages, contentType) {
    var ref = fb.doc(fb.collection(db, "users", current.uid, "aids"));
    var folder = "users/" + current.uid + "/aids/" + ref.id;
    var originalName = safeFileName((blob && blob.name) || row.name || "file");
    var originalPath = folder + "/" + originalName;
    var uploads = [
      fb.uploadBytes(fb.ref(storage, originalPath), htmlTyped(blob, originalName), { contentType: htmlContentType(originalName, contentType || (blob && blob.type)) || "application/octet-stream" })
    ];
    (pages || []).forEach(function (page, index) {
      if (!page) return;
      uploads.push(fb.uploadBytes(fb.ref(storage, folder + "/" + pageFile(index + 1)), page, { contentType: "image/jpeg" }));
    });
    return Promise.all(uploads).then(function () {
      return writeCloud(site, row, {
        storagePath: originalPath,
        contentType: contentType || (blob && blob.type) || "",
        size: (blob && blob.size) || 0,
        pageCount: (pages || []).filter(Boolean).length
      }, ref).then(function (view) {
        view.pages = (pages || []).filter(Boolean).map(function (page) { return URL.createObjectURL(page); });
        view.file = URL.createObjectURL(blob);
        view.fileBlob = blob;
        return view;
      });
    });
  }
  function uploadCloud(site, row, file) {
    var source = blobToFile(file, (file && file.name) || row.name || "file");
    if (row.type === "html" || isHtmlFile(source)) {
      row.type = "html";
      if (!row.name) row.name = (source && source.name) || "עזר";
      return putStorage(site, row, source, [], (source && source.type) || "text/html");
    }
    var lomda = row.kind === "לומדה" || row.type === "lomda" || row.type === "lomda-zip";
    return fileToPages(source, lomda ? { lomda: true } : null).then(function (parsed) {
      row.type = inferType(row, parsed);
      return putStorage(site, row, parsed.fileBlob || source, parsed.pages || [], (parsed.fileBlob && parsed.fileBlob.type) || (source && source.type) || "");
    });
  }
  function addAid(site, row, file) {
    return readyPromise.then(function () {
      if (!isOwner()) return Promise.reject(new Error("owner"));
      if (offlineMode || !db || !fb) return Promise.reject(new Error("offline"));
      row = Object.assign({}, row || {});
      if (file && isHtmlFile(file) && file.size <= HTML_MAX) {
        return readText(file).then(function (html) {
          if (htmlFitsDoc(html)) {
            row.type = "html";
            row.html = html;
            if (!row.name) row.name = file.name || "עזר";
            return writeCloud(site, row);
          }
          if (!storageOn()) {
            toast("העלאת קבצים תופעל בקרוב");
            return saveLocal(site, row, file);
          }
          row.type = "html";
          return uploadCloud(site, row, file);
        });
      }
      if (file && !storageOn()) {
        toast("העלאת קבצים תופעל בקרוב");
        return saveLocal(site, row, file);
      }
      if (file && storageOn()) return uploadCloud(site, row, file);
      if (row.fileBlob && storageOn()) return uploadCloud(site, row, row.fileBlob);
      if (row.fileBlob || (row.pages && row.pages.length && typeof row.pages[0] !== "string")) {
        toast("העלאת קבצים תופעל בקרוב");
        return saveLocal(site, row, null);
      }
      return writeCloud(site, row);
    });
  }
  function removeStored(data) {
    if (!storageOn() || !storage || !fb || !data || !data.storagePath) return Promise.resolve();
    var paths = [data.storagePath];
    var folder = data.storagePath.replace(/\/[^/]+$/, "");
    var count = Number(data.pageCount) || 0;
    for (var i = 1; i <= count; i++) paths.push(folder + "/" + pageFile(i));
    return Promise.all(paths.map(function (path) {
      return fb.deleteObject(fb.ref(storage, path)).catch(function () {});
    }));
  }
  function deleteAid(id, docPath) {
    return readyPromise.then(function () {
      if (!isOwner()) return Promise.reject(new Error("owner"));
      id = String(id || "");
      if (!id) return Promise.resolve();
      if (id.indexOf("local-") === 0) return idbDelete(id);
      if (offlineMode || !db || !fb || !current) {
        hideLegacy(id);
        return Promise.resolve();
      }
      var path = String(docPath || aidPaths[id] || "");
      if (!/^users\/[^/]+\/aids\/[^/]+$/.test(path)) {
        hideLegacy(id);
        return Promise.resolve();
      }
      var ref = fb.doc(db, path);
      return fb.getDoc(ref).then(function (snap) {
        if (!snap.exists()) {
          hideLegacy(id);
          return;
        }
        var data = snap.data() || {};
        return fb.deleteDoc(ref).then(function () { return removeStored(data); });
      });
    });
  }

  function ensureUserDoc() {
    if (!isOwner() || !db || !fb || !current) return Promise.resolve();
    return fb.setDoc(fb.doc(db, "users", current.uid), {
      displayName: current.displayName || "",
      email: current.email || "",
      updatedAt: fb.serverTimestamp()
    }, { merge: true }).catch(function () {});
  }
  function setMigratedAt() {
    if (!isOwner() || !db || !fb || !current) return Promise.resolve();
    return fb.setDoc(fb.doc(db, "users", current.uid), {
      displayName: current.displayName || "",
      email: current.email || "",
      migratedAt: fb.serverTimestamp(),
      updatedAt: fb.serverTimestamp()
    }, { merge: true }).catch(function () {});
  }
  function isAdmin() {
    return readyPromise.then(function () {
      if (!current || !db || !fb || offlineMode) return false;
      if (adminCache.uid === current.uid && adminCache.done) return adminCache.value;
      var uid = current.uid;
      return fb.getDoc(fb.doc(db, "admins", uid)).then(function (snap) {
        adminCache = { uid: uid, value: snap.exists(), done: true };
        return adminCache.value;
      }).catch(function () {
        adminCache = { uid: uid, value: false, done: true };
        return false;
      });
    });
  }
  function signIn() {
    return readyPromise.then(function () {
      if (offlineMode || !auth || !fb) throw new Error("offline");
      var provider = new fb.GoogleAuthProvider();
      return fb.signInWithPopup(auth, provider).catch(function (err) {
        var code = err && err.code;
        if (code === "auth/popup-blocked" || code === "auth/operation-not-supported-in-this-environment") {
          return fb.signInWithRedirect(auth, provider);
        }
        throw err;
      });
    });
  }
  function signOutUser() {
    clearAidCaches();
    adminCache = { uid: "", value: false };
    current = null;
    if (!auth || !fb) return Promise.resolve();
    return fb.signOut(auth).catch(function () {});
  }
  function scanLegacy() {
    return readLegacyItems().then(function (items) {
      var map = {};
      items.forEach(function (item) {
        var name = item.username;
        if (!map[name]) map[name] = { username: name, name: item.displayName || name, count: 0, fileCount: 0, items: [] };
        map[name].items.push(item);
        map[name].count += 1;
        if (item.fileLike) map[name].fileCount += 1;
      });
      return Object.keys(map).map(function (key) { return map[key]; }).filter(function (row) { return row.count > 0; });
    });
  }
  function loadLegacyIdSet() {
    if (!db || !fb) return Promise.resolve({});
    return Promise.all(["tefillin", "kiddushin", "berakhot"].map(querySite)).then(function (snaps) {
      var ids = {};
      snaps.forEach(function (snap) {
        if (!snap) return;
        snap.forEach(function (d) {
          var legacyId = (d.data() || {}).legacyId;
          if (legacyId) ids[legacyId] = true;
        });
      });
      return ids;
    });
  }
  function clearFilePending() {
    try {
      if (current) localStorage.removeItem("yh-files-pending:" + current.uid);
      localStorage.removeItem("yh-files-pending-browser");
    } catch (e) {}
  }
  function aidKey(item) {
    return [
      item.site || "",
      item.sugya || "",
      item.perek != null ? String(item.perek) : "",
      item.mish != null ? String(item.mish) : "",
      String(item.name || "").trim(),
      item.youtubeId || "",
      item.url || "",
      item.type === "quote" ? String(item.text || "").slice(0, 120) : ""
    ].join("\n");
  }
  function cloudSeen() {
    if (!db || !fb) return Promise.resolve(null);
    return Promise.all(["tefillin", "kiddushin", "berakhot"].map(querySite)).then(function (snaps) {
      if (snaps.some(function (snap) { return !snap; })) return null;
      var seen = { legacy: {}, keys: {} };
      snaps.forEach(function (snap) {
        snap.forEach(function (d) {
          var data = d.data() || {};
          if (data.legacyId) seen.legacy[data.legacyId] = true;
          seen.keys[aidKey(data)] = true;
        });
      });
      return seen;
    });
  }
  function alreadyInCloud(item, seen) {
    if (!seen) return false;
    if (item.legacyId && seen.legacy[item.legacyId]) return true;
    return !!seen.keys[aidKey(item)];
  }
  function markMigrationDone() {
    if (!current) return;
    lsSet("yh-migrated:" + current.uid, "1");
    lsSet("yh-legacy-done", "1");
    clearFilePending();
    setMigratedAt();
  }
  function rememberClaimed(names) {
    var prev = current ? readJson("yh-claimed:" + current.uid) : [];
    var shared = readJson("yh-claimed-browser");
    var set = {};
    (Array.isArray(prev) ? prev : []).concat(Array.isArray(shared) ? shared : []).concat(names || []).forEach(function (name) {
      if (name) set[name] = true;
    });
    var list = Object.keys(set);
    if (current) lsSet("yh-claimed:" + current.uid, JSON.stringify(list));
    lsSet("yh-claimed-browser", JSON.stringify(list));
  }
  function needsMigration() {
    return planMigration().then(function (accounts) { return !!(accounts && accounts.length); });
  }
  function dismissMigration() {
    lsSet("yh-migrate-dismissed", "1");
    clearFilePending();
  }
  function planMigration() {
    return readyPromise.then(function () {
      if (!isOwner() || offlineMode || !db || !fb) return [];
      if (lsGet("yh-migrate-dismissed") === "1") return [];
      var uid = current.uid;
      if (lsGet("yh-legacy-done") === "1" || lsGet("yh-migrated:" + uid) === "1") {
        clearFilePending();
        return [];
      }
      return fb.getDoc(fb.doc(db, "users", uid)).then(function (snap) {
        if (snap.exists() && snap.data() && snap.data().migratedAt) {
          lsSet("yh-legacy-done", "1");
          lsSet("yh-migrated:" + uid, "1");
          clearFilePending();
          return [];
        }
        return Promise.all([scanLegacy(), cloudSeen()]).then(function (pair) {
          var seen = pair[1];
          if (!seen) return [];
          var left = (pair[0] || []).map(function (account) {
            var items = (account.items || []).filter(function (item) { return !alreadyInCloud(item, seen); });
            if (!items.length) return null;
            var fileCount = 0;
            items.forEach(function (item) { if (item.fileLike) fileCount += 1; });
            return {
              username: account.username,
              name: account.name,
              count: items.length,
              fileCount: fileCount,
              items: items
            };
          }).filter(Boolean);
          if (!left.length) {
            markMigrationDone();
            return [];
          }
          return left;
        });
      }).catch(function () { return []; });
    });
  }
  function migrateLegacy(usernames) {
    return readyPromise.then(function () {
      if (!isOwner()) return { migrated: 0, pendingFiles: 0 };
      var want = {};
      (usernames || []).forEach(function (name) { if (name) want[name] = true; });
      return scanLegacy().then(function (accounts) {
        var items = [];
        accounts.forEach(function (account) {
          if (want[account.username]) items = items.concat(account.items);
        });
        return loadLegacyIdSet().then(function (have) {
        var migrated = 0;
        var pending = 0;
        var failed = 0;
        var chain = Promise.resolve();
        items.forEach(function (item) {
          chain = chain.then(function () {
            if (item.legacyId && have[item.legacyId]) return;
            if (item.fileLike && !storageOn()) {
              pending += 1;
              return;
            }
            var file = item.fileLike && storageOn() ? blobToFile(item.fileBlob, item.name) : null;
            return addAid(item.site || (global.YH_SITE || "tefillin"), {
              sugya: item.sugya,
              perek: item.perek,
              mish: item.mish,
              type: item.type,
              role: item.role,
              kind: item.kind,
              name: item.name,
              url: item.url,
              youtubeId: item.youtubeId,
              text: item.text,
              html: item.html,
              legacyId: item.legacyId,
              pages: item.pages,
              fileBlob: item.fileBlob
            }, file).then(function () {
              if (item.legacyId) have[item.legacyId] = true;
              migrated += 1;
            }).catch(function () { failed += 1; });
          });
        });
        return chain.then(function () {
          var names = Object.keys(want);
          if (pending > 0 || failed === 0) rememberClaimed(names);
          if (failed > 0) return { migrated: migrated, pendingFiles: pending, failed: failed };
          if (pending > 0) {
            lsSet("yh-files-pending:" + current.uid, "1");
            lsSet("yh-files-pending-browser", "1");
          } else {
            try {
              localStorage.removeItem("yh-files-pending:" + current.uid);
              localStorage.removeItem("yh-files-pending-browser");
            } catch (e) {}
          }
          lsSet("yh-migrated:" + current.uid, "1");
          lsSet("yh-legacy-done", "1");
          return setMigratedAt().then(function () { return { migrated: migrated, pendingFiles: pending, failed: 0 }; });
        });
        });
      });
    });
  }

  function boot() {
    if (!global.YH_FIREBASE_CONFIG) { failOffline(); return; }
    Promise.all([
      import(SDK + "firebase-app.js"),
      import(SDK + "firebase-auth.js"),
      import(SDK + "firebase-firestore.js"),
      import(SDK + "firebase-storage.js")
    ]).then(function (mods) {
      fb = {
        initializeApp: mods[0].initializeApp,
        getAuth: mods[1].getAuth,
        setPersistence: mods[1].setPersistence,
        browserLocalPersistence: mods[1].browserLocalPersistence,
        GoogleAuthProvider: mods[1].GoogleAuthProvider,
        signInWithPopup: mods[1].signInWithPopup,
        signInWithRedirect: mods[1].signInWithRedirect,
        signOut: mods[1].signOut,
        onAuthStateChanged: mods[1].onAuthStateChanged,
        getRedirectResult: mods[1].getRedirectResult,
        connectAuthEmulator: mods[1].connectAuthEmulator,
        initializeFirestore: mods[2].initializeFirestore,
        getFirestore: mods[2].getFirestore,
        persistentLocalCache: mods[2].persistentLocalCache,
        persistentMultipleTabManager: mods[2].persistentMultipleTabManager,
        memoryLocalCache: mods[2].memoryLocalCache,
        collection: mods[2].collection,
        collectionGroup: mods[2].collectionGroup,
        doc: mods[2].doc,
        query: mods[2].query,
        where: mods[2].where,
        getDocs: mods[2].getDocs,
        getDoc: mods[2].getDoc,
        setDoc: mods[2].setDoc,
        deleteDoc: mods[2].deleteDoc,
        serverTimestamp: mods[2].serverTimestamp,
        connectFirestoreEmulator: mods[2].connectFirestoreEmulator,
        getStorage: mods[3].getStorage,
        ref: mods[3].ref,
        uploadBytes: mods[3].uploadBytes,
        getDownloadURL: mods[3].getDownloadURL,
        deleteObject: mods[3].deleteObject,
        connectStorageEmulator: mods[3].connectStorageEmulator
      };
      var app = fb.initializeApp(global.YH_FIREBASE_CONFIG);
      try {
        db = fb.initializeFirestore(app, {
          localCache: fb.persistentLocalCache({ tabManager: fb.persistentMultipleTabManager() })
        });
      } catch (e) {
        try { db = fb.initializeFirestore(app, { localCache: fb.memoryLocalCache() }); }
        catch (e2) { db = fb.getFirestore(app); }
      }
      auth = fb.getAuth(app);
      try { storage = fb.getStorage(app); } catch (e3) { storage = null; }
      if (useEmu()) {
        fb.connectAuthEmulator(auth, "http://127.0.0.1:9099", { disableWarnings: true });
        fb.connectFirestoreEmulator(db, "127.0.0.1", 8080);
        if (storage) fb.connectStorageEmulator(storage, "127.0.0.1", 9199);
      }
      // Keep Google sign-in across Chrome restarts (same origin: yh-edu.github.io).
      return fb.setPersistence(auth, fb.browserLocalPersistence).catch(function () {}).then(function () {
        return fb.getRedirectResult(auth).catch(function () {});
      });
    }).then(function () {
      if (!auth || !fb) { failOffline(); return; }
      fb.onAuthStateChanged(auth, function (next) {
        if ((next && next.uid) !== (current && current.uid)) clearAidCaches();
        current = next || null;
        adminCache = { uid: "", value: false };
        if (current) {
          lsSet("yh-last-uid", current.uid);
          if (isOwner()) ensureUserDoc();
        }
        markReady();
      });
    }).catch(function () { failOffline(); });
  }

  global.YHAccounts = {
    ready: function () { return readyPromise; },
    signIn: signIn,
    signOut: signOutUser,
    user: user,
    isOwner: isOwner,
    isAdmin: isAdmin,
    listAids: listAids,
    addAid: addAid,
    deleteAid: deleteAid,
    fileToPages: fileToPages,
    offline: function () { return offlineMode; },
    scanLegacy: scanLegacy,
    migrateLegacy: migrateLegacy,
    needsMigration: needsMigration,
    planMigration: planMigration,
    dismissMigration: dismissMigration
  };
  ["addAid", "deleteAid", "signOut"].forEach(wrapClear);
  boot();
})(window);
