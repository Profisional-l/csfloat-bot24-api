"use strict";
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const ALLOWED = ["csfloat-bot24-api.js", "csfloat-bot24-market.js", "bot24-update.js", "1_CHECK.cmd", "2_START.cmd", "3_UPDATE.cmd", "ИНСТРУКЦИЯ.txt", "config.example.json"];
const sha = bytes => crypto.createHash("sha256").update(bytes).digest("hex");

function validateManifest(manifest) {
  if (manifest.schema !== 1 || typeof manifest.version !== "string" || typeof manifest.releaseId !== "string" ||
      !Array.isArray(manifest.files) || manifest.files.length !== ALLOWED.length) throw Error("Неверный формат обновления.");
  const names = new Set();
  for (const file of manifest.files) {
    if (!ALLOWED.includes(file.name) || names.has(file.name) || !/^[a-f0-9]{64}$/.test(file.sha256) ||
        !Number.isSafeInteger(file.size) || file.size < 1 || file.size > 2_000_000) throw Error("Недопустимый файл обновления.");
    names.add(file.name);
  }
  return manifest;
}

function acquireLock(root) {
  const file = path.join(root, "api.lock");
  if (fs.existsSync(file)) {
    const pid = Number(fs.readFileSync(file, "utf8"));
    if (!Number.isSafeInteger(pid) || pid <= 0) throw Error("Не удалось проверить api.lock. Останови бота и проверь файл.");
    let alive = true;
    try { process.kill(pid, 0); } catch (error) { if (error.code === "ESRCH") alive = false; }
    if (alive) throw Error("Сначала останови бота и закрой другое окно обновления.");
    fs.unlinkSync(file);
  }
  fs.writeFileSync(file, String(process.pid), { flag: "wx" });
  return () => { try { if (fs.readFileSync(file, "utf8") === String(process.pid)) fs.unlinkSync(file); } catch {} };
}

function validateDownload(file, bytes) {
  if (bytes.length !== file.size || sha(bytes) !== file.sha256) throw Error(`Проверка файла ${file.name} не прошла. Обновление отменено.`);
}

const MANAGED = /^(?:stage|backup)-(?:\d{17}-)?[A-Za-z0-9]{6}(?:-[a-f0-9]{6})?$/;

function assertInside(base, directory) {
  const realBase = fs.realpathSync(base), resolved = path.resolve(directory);
  if (!resolved.startsWith(realBase + path.sep) || fs.lstatSync(resolved).isSymbolicLink() ||
      !fs.realpathSync(resolved).startsWith(realBase + path.sep)) throw Error("Небезопасный путь служебной папки; очистка отменена.");
  // Do not recurse through junctions/symlinks during removal or migration.
  for (const entry of fs.readdirSync(resolved, { withFileTypes: true })) {
    const child = path.join(resolved, entry.name);
    if (fs.lstatSync(child).isSymbolicLink()) throw Error("Ссылка внутри служебной папки; очистка пропущена.");
    if (entry.isDirectory()) assertInside(realBase, child);
  }
  return resolved;
}

function servicePaths(root) {
  root = fs.realpathSync(root);
  const service = path.join(root, ".updates");
  const stages = path.join(service, "staging"), backups = path.join(service, "backups");
  for (const folder of [service, stages, backups]) {
    if (fs.existsSync(folder) && (fs.lstatSync(folder).isSymbolicLink() || !fs.statSync(folder).isDirectory())) throw Error("Проверь служебную папку .updates: вместо обычной папки найдена ссылка или файл.");
    fs.mkdirSync(folder, { recursive: true });
    if (!fs.realpathSync(folder).startsWith(root + path.sep)) throw Error("Служебная папка находится вне папки бота.");
  }
  return { root, service, stages, backups };
}

function removeManaged(base, folder) {
  if (!MANAGED.test(path.basename(folder))) throw Error("Имя папки не относится к обновлениям.");
  const checked = assertInside(base, folder);
  fs.rmSync(checked, { recursive: true, force: true });
}

function backupState(root, state) {
  const paths = servicePaths(root);
  const folder = path.join(paths.service, "state-backups");
  if (fs.existsSync(folder) && (fs.lstatSync(folder).isSymbolicLink() || !fs.statSync(folder).isDirectory())) throw Error("Проверь папку резервных копий базы: найдена ссылка или файл.");
  fs.mkdirSync(folder, { recursive: true });
  if (!fs.realpathSync(folder).startsWith(paths.root + path.sep)) throw Error("Папка резервных копий базы находится вне папки бота.");
  const stamp = new Date().toISOString().replace(/\D/g, "");
  const file = path.join(folder, `state-${stamp}-${crypto.randomBytes(3).toString("hex")}.json`);
  const fd = fs.openSync(file, "wx");
  try { fs.writeFileSync(fd, JSON.stringify(state, null, 2)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  const files = fs.readdirSync(folder).filter(name => /^state-\d{17}-[a-f0-9]{6}\.json$/.test(name))
    .map(name => path.join(folder, name)).filter(name => fs.lstatSync(name).isFile() && !fs.lstatSync(name).isSymbolicLink())
    .sort((a, b) => Number(b === file) - Number(a === file) || fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs || b.localeCompare(a));
  for (const old of files.slice(3)) {
    if (path.dirname(path.resolve(old)) !== fs.realpathSync(folder)) throw Error("Небезопасный путь копии базы.");
    fs.unlinkSync(old);
  }
  return file;
}

function maintainService(root, { keep = [], log = () => {} } = {}) {
  const paths = servicePaths(root);
  let moved = 0, removed = 0;
  for (const entry of fs.readdirSync(paths.root, { withFileTypes: true })) {
    const match = entry.name.match(/^\.update-(stage|backup)-([A-Za-z0-9]{6})$/);
    if (!match || !entry.isDirectory()) continue;
    const source = path.join(paths.root, entry.name);
    try {
      assertInside(paths.root, source);
      const parent = match[1] === "stage" ? paths.stages : paths.backups;
      let target = path.join(parent, `${match[1]}-${match[2]}`);
      if (fs.existsSync(target)) target += "-" + crypto.randomBytes(3).toString("hex");
      // Parent is verified by servicePaths; source is confined by assertInside.
      fs.renameSync(source, target); moved++;
    } catch { log(`Служебную папку ${entry.name} пока не удалось перенести; попробую при следующем запуске.`); }
  }
  const oldInfo = path.join(paths.root, "installed-release.json");
  if (fs.existsSync(oldInfo) && fs.lstatSync(oldInfo).isFile() && !fs.lstatSync(oldInfo).isSymbolicLink()) {
    const targetInfo = path.join(paths.service, "installed-release.json");
    if (fs.existsSync(targetInfo) && fs.lstatSync(targetInfo).isSymbolicLink()) throw Error("Ссылка вместо служебного файла версии; перенос отменён.");
    if (!fs.existsSync(targetInfo)) fs.copyFileSync(oldInfo, targetInfo);
    fs.unlinkSync(oldInfo);
  }
  for (const entry of fs.readdirSync(paths.stages, { withFileTypes: true })) {
    if (!entry.isDirectory() || !MANAGED.test(entry.name) || !entry.name.startsWith("stage-")) continue;
    try { removeManaged(paths.root, path.join(paths.stages, entry.name)); removed++; }
    catch { log("Не удалось удалить временную папку обновления; попробую позже."); }
  }
  const protectedPaths = new Set(keep.map(folder => path.resolve(folder)));
  const backups = fs.readdirSync(paths.backups, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && entry.name.startsWith("backup-") && MANAGED.test(entry.name))
    .map(entry => ({ folder: path.join(paths.backups, entry.name), time: fs.statSync(path.join(paths.backups, entry.name)).mtimeMs }))
    .sort((a, b) => b.time - a.time || b.folder.localeCompare(a.folder));
  const regular = backups.filter(entry => !fs.existsSync(path.join(entry.folder, ".recovery-required")));
  regular.sort((a, b) => Number(protectedPaths.has(b.folder)) - Number(protectedPaths.has(a.folder)) || b.time - a.time || b.folder.localeCompare(a.folder));
  const retained = new Set(regular.slice(0, 3).map(entry => entry.folder));
  for (const entry of regular) {
    if (retained.has(entry.folder)) continue;
    try { removeManaged(paths.root, entry.folder); removed++; }
    catch { log("Старую резервную копию пока не удалось удалить; попробую позже."); }
  }
  if (moved || removed) log(`Папка приведена в порядок: временные файлы и резервные копии — в .updates. Перенесено: ${moved}, очищено: ${removed}.`);
  return { ...paths, moved, removed };
}

function applyFiles(root, manifest, downloaded, checkSyntax = true) {
  validateManifest(manifest);
  const paths = servicePaths(root);
  const stage = fs.mkdtempSync(path.join(paths.stages, "stage-"));
  try {
  // All files and hashes are checked before the first replacement.
  for (const file of manifest.files) {
    const bytes = downloaded.get(file.name);
    if (!Buffer.isBuffer(bytes)) throw Error(`Не скачан ${file.name}.`);
    validateDownload(file, bytes);
    const staged = path.join(stage, file.name);
    fs.writeFileSync(staged, bytes);
    if (checkSyntax && file.name.endsWith(".js")) {
      if (spawnSync(process.execPath, ["--check", staged], { windowsHide: true }).status !== 0) throw Error(`Ошибка кода в ${file.name}. Обновление отменено.`);
    }
  }
  const stamp = new Date().toISOString().replace(/\D/g, "");
  const backup = fs.mkdtempSync(path.join(paths.backups, `backup-${stamp}-`));
  const written = [];
  try {
    for (const file of manifest.files) {
      const dest = path.join(root, file.name);
      const existed = fs.existsSync(dest);
      if (existed) fs.copyFileSync(dest, path.join(backup, file.name));
      written.push({ name: file.name, existed });
      fs.copyFileSync(path.join(stage, file.name), dest);
    }
    const info = path.join(paths.service, "installed-release.json");
    if (fs.existsSync(info) && fs.lstatSync(info).isSymbolicLink()) throw Error("Ссылка вместо служебного файла версии; обновление отменено.");
    fs.writeFileSync(info, JSON.stringify(manifest, null, 2));
  } catch (error) {
    try {
    for (const file of written.reverse()) {
      const dest = path.join(root, file.name);
      if (file.existed) fs.copyFileSync(path.join(backup, file.name), dest);
      else if (fs.existsSync(dest)) fs.unlinkSync(dest);
    }
    } catch (rollbackError) {
      fs.writeFileSync(path.join(backup, ".recovery-required"), "Rollback incomplete. Preserve this backup.\n");
      throw Error(`Не удалось полностью откатить обновление. Резервная копия сохранена: ${backup}`);
    }
    throw error;
  }
  removeManaged(paths.root, stage);
  maintainService(root, { keep: [backup] });
  return backup;
  } finally {
    if (fs.existsSync(stage)) { try { removeManaged(paths.root, stage); } catch {} }
  }
}

async function githubFile(source, ref, name, token, request = fetch) {
  const url = `https://api.github.com/repos/${source.owner}/${source.repository}/contents/${encodeURIComponent(name)}?ref=${encodeURIComponent(ref)}`;
  const response = await request(url, {
    headers: { Accept: "application/vnd.github.raw+json", "User-Agent": "CSFloat-Bot24-Updater",
      ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    signal: AbortSignal.timeout(30000), redirect: "error",
  });
  if (!response.ok) throw Error(response.status === 401 || response.status === 403 || response.status === 404
    ? `GitHub HTTP ${response.status}: проверь адрес и доступ. Для приватного репозитория нужен github-token.txt с правом чтения Contents.`
    : `GitHub HTTP ${response.status}; файлы бота не изменены.`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > 2_000_000) throw Error("Слишком большой ответ сервера обновлений.");
  return bytes;
}

async function update(root, { request = fetch, log = console.log, checkOnly = false } = {}) {
  const source = JSON.parse(fs.readFileSync(path.join(root, "update-source.json"), "utf8").replace(/^\uFEFF/, ""));
  if (!/^[A-Za-z0-9-]+$/.test(source.owner) || !/^[A-Za-z0-9_.-]+$/.test(source.repository) ||
      typeof source.branch !== "string" || !source.branch || source.branch.length > 200) throw Error("Проверь update-source.json.");
  const tokenFile = path.join(root, "github-token.txt");
  const token = (process.env.BOT24_UPDATE_TOKEN || (fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile, "utf8") : "")).trim();
  const unlock = acquireLock(root);
  try {
    if (!checkOnly) maintainService(root, { log });
    const commitResponse = await request(`https://api.github.com/repos/${source.owner}/${source.repository}/commits/${encodeURIComponent(source.branch)}`, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "CSFloat-Bot24-Updater", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      signal: AbortSignal.timeout(30000), redirect: "error",
    });
    if (!commitResponse.ok) throw Error(`GitHub HTTP ${commitResponse.status}: репозиторий/ветка недоступны. Для приватного репозитория заполни github-token.txt токеном с правом чтения Contents.`);
    const commit = (await commitResponse.json()).sha;
    if (!/^[a-f0-9]{40}$/.test(commit)) throw Error("GitHub не вернул идентификатор обновления.");
    const bytes = await githubFile(source, commit, "update-manifest.json", token, request);
    const manifest = validateManifest(JSON.parse(bytes.toString("utf8")));
    const changed = manifest.files.some(file => !fs.existsSync(path.join(root, file.name)) || sha(fs.readFileSync(path.join(root, file.name))) !== file.sha256);
    if (!changed) { log("У тебя уже последняя версия."); return false; }
    if (checkOnly) { log(`Доступно обновление ${manifest.version}. Открой 3_UPDATE.cmd.`); return true; }
    const downloaded = new Map();
    for (const file of manifest.files) {
      const content = await githubFile(source, commit, file.name, token, request);
      validateDownload(file, content); downloaded.set(file.name, content);
    }
    const backup = applyFiles(root, manifest, downloaded);
    log(`Обновление ${manifest.version} установлено. Ключи, список предметов и состояние сохранены.\nКопия старого кода: ${backup}\nТеперь можешь открыть 2_START.cmd.`);
    return true;
  } finally { unlock(); }
}

function maintenance(root, log = console.log) {
  const unlock = acquireLock(root);
  try { return maintainService(root, { log }); } finally { unlock(); }
}
if (require.main === module) {
  if (process.argv.includes("--maintenance")) {
    try { maintenance(__dirname); } catch (error) { console.error(error.message); process.exitCode = 1; }
  } else update(__dirname, { checkOnly: process.argv.includes("--check") }).catch(error => {
    console.error(error.message); process.exitCode = 1;
  });
}
module.exports = { ALLOWED, sha, validateManifest, validateDownload, acquireLock, applyFiles, githubFile, update, maintainService, maintenance, backupState };
