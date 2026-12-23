import { world, system, EquipmentSlot } from "@minecraft/server";
import { ActionFormData, ModalFormData, FormCancelationReason } from "@minecraft/server-ui";
import {
  makeKey,
  getNumberProp,
  setNumberProp,
  setStringProp,
  getJsonArrayProp,
  setJsonArrayProp
} from "../core/storage.js";
import { isHostPlayer } from "../core/host_auth.js";
import { showFormWithRetry } from "../core/ui_manager.js";

const MAX_TOTAL_KEY = makeKey("f04", "max_total");
const MAX_PER_PLAYER_KEY = makeKey("f04", "max_per_player");
const LIST_JSON_KEY = makeKey("f04", "list_json");

const DEFAULT_MAX_TOTAL = 100;
const MIN_MAX_TOTAL = 1;
const MAX_MAX_TOTAL = 150;

const DEFAULT_MAX_PER_PLAYER = 20;
const MIN_MAX_PER_PLAYER = 1;
const MAX_MAX_PER_PLAYER = 100;

const GUI_OPEN_COOLDOWN_TICKS = 10;
const REGISTER_COOLDOWN_TICKS = 40;
const MAX_NAME_LENGTH = 24;
const STICK_DOWN_MIN_PITCH = 45;

const DIMENSION_LABELS = {
  "minecraft:overworld": "現世",
  overworld: "現世",
  "minecraft:nether": "ネザー",
  nether: "ネザー",
  "minecraft:the_end": "ジ・エンド",
  the_end: "ジ・エンド"
};

const lastGuiOpenTickByPlayer = new Map();
const lastRegisterTickByPlayer = new Map();
const activeGuiPlayers = new Set();
let uidCounter = 0;

/**
 * プレイヤーオブジェクトが有効なプレイヤーエンティティか判定する。
 * @param {unknown} player
 * @returns {boolean}
 */
function isValidPlayer(player) {
  return Boolean(player && player.isValid && player.typeId === "minecraft:player");
}

/**
 * プレイヤーへ安全にチャットメッセージを送信する。
 * @param {import("@minecraft/server").Player} player
 * @param {string} message
 */
function sendPlayerMessage(player, message) {
  try {
    player.sendMessage(message);
  } catch {
    // チャット送信失敗は無視
  }
}

/**
 * 指定ティック数だけ待機する。
 * @param {number} ticks
 * @returns {Promise<void>}
 */
function waitTicks(ticks) {
  return new Promise((resolve) => {
    system.runTimeout(resolve, ticks);
  });
}

/**
 * 全プレイヤー向けGUIで UserBusy 時にリトライしつつフォームを表示する。
 * @param {import("@minecraft/server").Player} player
 * @param {ActionFormData | ModalFormData} form
 * @param {number} [maxRetries=20]
 * @param {number} [retryDelayTicks=2]
 */
async function showPlayerFormWithRetry(player, form, maxRetries = 20, retryDelayTicks = 2) {
  if (!isValidPlayer(player)) {
    return undefined;
  }

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (!isValidPlayer(player)) {
      return undefined;
    }
    let response;
    try {
      response = await form.show(player);
    } catch {
      return undefined;
    }
    if (
      response.canceled &&
      response.cancelationReason === FormCancelationReason.UserBusy &&
      attempt < maxRetries
    ) {
      await waitTicks(retryDelayTicks);
      continue;
    }
    return response;
  }
  return undefined;
}

/**
 * ディメンションIDを日本語表示名に変換する。
 * @param {string} dimensionId
 * @returns {string}
 */
function getDimensionLabel(dimensionId) {
  const key = String(dimensionId || "").toLowerCase();
  return DIMENSION_LABELS[key] || String(dimensionId || "不明");
}

/**
 * 整数設定値を範囲内に正規化して読み込む。
 * @param {string} propKey
 * @param {number} defaultValue
 * @param {number} minValue
 * @param {number} maxValue
 * @returns {number}
 */
function getClampedIntSetting(propKey, defaultValue, minValue, maxValue) {
  const raw = Math.trunc(getNumberProp(propKey, defaultValue));
  if (!Number.isFinite(raw) || raw < minValue) {
    return minValue;
  }
  if (raw > maxValue) {
    return maxValue;
  }
  return raw;
}

function getMaxTotal() {
  return getClampedIntSetting(MAX_TOTAL_KEY, DEFAULT_MAX_TOTAL, MIN_MAX_TOTAL, MAX_MAX_TOTAL);
}

function getMaxPerPlayer() {
  return getClampedIntSetting(
    MAX_PER_PLAYER_KEY,
    DEFAULT_MAX_PER_PLAYER,
    MIN_MAX_PER_PLAYER,
    MAX_MAX_PER_PLAYER
  );
}

/**
 * 座標レコード1つを検証・正規化する。破損レコードは undefined を返す。
 * @param {unknown} raw
 */
function normalizeCoordinateRecord(raw) {
  if (!raw || typeof raw !== "object") {
    return undefined;
  }
  const obj = raw;
  if (
    typeof obj.uid !== "string" ||
    obj.uid.length === 0 ||
    typeof obj.name !== "string" ||
    obj.name.length === 0 ||
    typeof obj.dimensionId !== "string" ||
    obj.dimensionId.length === 0 ||
    typeof obj.creatorId !== "string" ||
    obj.creatorId.length === 0
  ) {
    return undefined;
  }
  const x = Number(obj.x);
  const y = Number(obj.y);
  const z = Number(obj.z);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
    return undefined;
  }
  return {
    uid: obj.uid,
    name: obj.name,
    dimensionId: obj.dimensionId,
    x: Math.trunc(x),
    y: Math.trunc(y),
    z: Math.trunc(z),
    creatorName: typeof obj.creatorName === "string" && obj.creatorName.length > 0 ? obj.creatorName : "プレイヤー",
    creatorId: obj.creatorId
  };
}

/**
 * 保存済みの共有座標レコード一覧を読み込む。
 * @returns {Array<{ uid: string, name: string, dimensionId: string, x: number, y: number, z: number, creatorName: string, creatorId: string }>}
 */
function getCoordinateRecords() {
  const rawList = getJsonArrayProp(LIST_JSON_KEY, []);
  const records = [];
  for (const item of rawList) {
    const normalized = normalizeCoordinateRecord(item);
    if (normalized) {
      records.push(normalized);
    }
  }
  return records;
}

/**
 * 共有座標レコード一覧を保存する。
 * @param {Array<object>} records
 * @returns {boolean}
 */
function saveCoordinateRecords(records) {
  return setJsonArrayProp(LIST_JSON_KEY, records);
}

/**
 * 重複しにくい一意の座標レコードIDを生成する。
 * @returns {string}
 */
function generateUid() {
  uidCounter = (uidCounter + 1) % 10000;
  const randPart = Math.random().toString(36).slice(2, 6).padEnd(4, "0");
  const seqPart = uidCounter.toString(36);
  return `${Date.now()}_${randPart}${seqPart}`;
}

/**
 * 座標名から装飾コード（§）・制御空白を除去してトリムする。
 * @param {unknown} rawName
 * @returns {string}
 */
function sanitizeCoordinateName(rawName) {
  return String(rawName ?? "")
    .replace(/§[0-9A-Za-z]/g, "")
    .replace(/§/g, "")
    .replace(/[\r\n\t]+/g, " ")
    .trim();
}

/**
 * プレイヤーのピッチ角（上下の向き: 真上=-90 / 水平=0 / 真下=+90）を取得する。
 * @param {import("@minecraft/server").Player} player
 * @returns {number | undefined}
 */
function getPlayerPitch(player) {
  try {
    const rot = player.getRotation();
    return rot && typeof rot.x === "number" && Number.isFinite(rot.x) ? rot.x : undefined;
  } catch {
    return undefined;
  }
}

/**
 * プレイヤーがメインハンドに木の棒を保持しているか判定する。
 * @param {import("@minecraft/server").Player} player
 * @param {import("@minecraft/server").ItemStack | undefined} eventItemStack
 * @returns {boolean}
 */
function isHoldingStickInMainhand(player, eventItemStack) {
  try {
    const equippable = player.getComponent("minecraft:equippable");
    if (equippable) {
      const mainhandItem = equippable.getEquipment(EquipmentSlot.Mainhand);
      return Boolean(mainhandItem && mainhandItem.typeId === "minecraft:stick");
    }
  } catch {
    // equippable 取得不可時はイベント側の itemStack でフォールバック判定
  }
  return Boolean(eventItemStack && eventItemStack.typeId === "minecraft:stick");
}

/**
 * 新規登録画面（3.2）を開く。
 * @param {import("@minecraft/server").Player} player
 */
async function openCreateCoordinateForm(player) {
  if (!isValidPlayer(player)) {
    return;
  }

  let dimensionId = "minecraft:overworld";
  let x = 0;
  let y = 0;
  let z = 0;
  try {
    dimensionId = player.dimension?.id ?? "minecraft:overworld";
    x = Math.floor(player.location.x);
    y = Math.floor(player.location.y);
    z = Math.floor(player.location.z);
  } catch {
    return;
  }

  const dimLabel = getDimensionLabel(dimensionId);
  const locationText = `登録地点: ${dimLabel} / X: ${x}, Y: ${y}, Z: ${z}`;
  const form = new ModalFormData().title("座標の新規登録");
  if (typeof form.label === "function") {
    form.label(locationText);
    form.textField(
      "座標の名前（最大24文字・未入力で自動番号）",
      "例: 拠点、ネザー要塞（空欄でも登録可）"
    );
  } else {
    form.textField(
      `${locationText}\n座標の名前（最大24文字・未入力で自動番号）`,
      "例: 拠点、ネザー要塞（空欄でも登録可）"
    );
  }
  form.submitButton("登録する");

  const response = await showPlayerFormWithRetry(player, form);
  if (!response || response.canceled || !response.formValues) {
    if (response && response.cancelationReason === FormCancelationReason.UserClosed) {
      await openCoordinateListForm(player);
    }
    return;
  }

  const nowTick = system.currentTick;
  const lastRegisterTick = lastRegisterTickByPlayer.get(player.id);
  if (typeof lastRegisterTick === "number" && nowTick - lastRegisterTick < REGISTER_COOLDOWN_TICKS) {
    sendPlayerMessage(
      player,
      "§c[座標共有] 連続登録クールダウン中です。少し待ってから再度お試しください。"
    );
    return;
  }

  const records = getCoordinateRecords();
  const maxTotal = getMaxTotal();
  const maxPerPlayer = getMaxPerPlayer();

  if (records.length >= maxTotal) {
    sendPlayerMessage(
      player,
      `§c[座標共有] ワールド全体の登録上限（${maxTotal}）に達しているため、登録できません。`
    );
    return;
  }

  const myCount = records.filter((record) => record.creatorId === player.id).length;
  if (myCount >= maxPerPlayer) {
    sendPlayerMessage(
      player,
      `§c[座標共有] あなたの登録上限（${maxPerPlayer}）に達しているため、登録できません。`
    );
    return;
  }

  const rawInput = response.formValues.find((val) => typeof val === "string") ?? "";
  const sanitizedInput = sanitizeCoordinateName(rawInput);
  const finalName = sanitizedInput.length === 0 ? String(records.length + 1) : sanitizedInput;
  const charCount = [...finalName].length;

  if (charCount > MAX_NAME_LENGTH) {
    sendPlayerMessage(
      player,
      "§c[座標共有] 座標の名前は 24 文字以内で入力してください（装飾コード「§」は使用できません）。"
    );
    return;
  }

  const creatorName = String(player.name || "プレイヤー");
  const newRecord = {
    uid: generateUid(),
    name: finalName,
    dimensionId,
    x,
    y,
    z,
    creatorName,
    creatorId: player.id
  };

  if (!saveCoordinateRecords([newRecord, ...records])) {
    sendPlayerMessage(
      player,
      "§c[座標共有] 座標データの保存に失敗しました。登録数が多すぎる可能性があります。"
    );
    return;
  }

  lastRegisterTickByPlayer.set(player.id, nowTick);

  const broadcastText = `§b[座標共有] ${creatorName} が座標「${finalName}」を登録しました（${dimLabel}: ${x}, ${y}, ${z}）`;
  for (const member of world.getAllPlayers()) {
    if (!isValidPlayer(member)) {
      continue;
    }
    sendPlayerMessage(member, broadcastText);
    try {
      member.playSound("note.pling");
    } catch {
      // 効果音失敗は無視
    }
  }
}

/**
 * 座標名の修正画面を開く（登録者本人またはホストのみ）。
 * @param {import("@minecraft/server").Player} player
 * @param {string} targetUid
 */
async function openEditCoordinateForm(player, targetUid) {
  if (!isValidPlayer(player)) {
    return;
  }

  const records = getCoordinateRecords();
  const record = records.find((item) => item.uid === targetUid);
  if (!record) {
    sendPlayerMessage(player, "§c[座標共有] 指定された座標はすでに削除されています。");
    await openCoordinateListForm(player);
    return;
  }

  if (player.id !== record.creatorId && !isHostPlayer(player)) {
    sendPlayerMessage(player, "§c[座標共有] この座標を修正する権限がありません。");
    await openCoordinateDetailForm(player, targetUid);
    return;
  }

  const dimLabel = getDimensionLabel(record.dimensionId);
  const locationText = `登録地点: ${dimLabel} / X: ${record.x}, Y: ${record.y}, Z: ${record.z}`;
  const form = new ModalFormData().title("座標名の修正");
  if (typeof form.label === "function") {
    form.label(locationText);
    form.textField(
      "座標の名前（最大24文字・未入力で自動番号）",
      "例: 拠点、ネザー要塞（空欄でも保存可）",
      {
        defaultValue: record.name
      }
    );
  } else {
    form.textField(
      `${locationText}\n座標の名前（最大24文字・未入力で自動番号）`,
      "例: 拠点、ネザー要塞（空欄でも保存可）",
      {
        defaultValue: record.name
      }
    );
  }
  form.submitButton("保存する");

  const response = await showPlayerFormWithRetry(player, form);
  if (!response || response.canceled || !response.formValues) {
    if (response && response.cancelationReason === FormCancelationReason.UserClosed) {
      await openCoordinateDetailForm(player, targetUid);
    }
    return;
  }

  const latestRecords = getCoordinateRecords();
  const targetIndex = latestRecords.findIndex((item) => item.uid === targetUid);
  if (targetIndex === -1) {
    sendPlayerMessage(player, "§c[座標共有] 指定された座標はすでに削除されています。");
    await openCoordinateListForm(player);
    return;
  }

  const target = latestRecords[targetIndex];
  if (player.id !== target.creatorId && !isHostPlayer(player)) {
    sendPlayerMessage(player, "§c[座標共有] この座標を修正する権限がありません。");
    await openCoordinateDetailForm(player, targetUid);
    return;
  }

  const rawInput = response.formValues.find((val) => typeof val === "string") ?? "";
  const sanitizedInput = sanitizeCoordinateName(rawInput);
  const nextName =
    sanitizedInput.length === 0 ? String(latestRecords.length + 1) : sanitizedInput;
  const charCount = [...nextName].length;

  if (charCount > MAX_NAME_LENGTH) {
    sendPlayerMessage(
      player,
      "§c[座標共有] 座標の名前は 24 文字以内で入力してください（装飾コード「§」は使用できません）。"
    );
    return;
  }

  const updatedRecords = latestRecords.map((item, idx) =>
    idx === targetIndex ? { ...item, name: nextName } : item
  );
  if (!saveCoordinateRecords(updatedRecords)) {
    sendPlayerMessage(
      player,
      "§c[座標共有] 座標データの保存に失敗しました。登録数が多すぎる可能性があります。"
    );
    await openCoordinateDetailForm(player, targetUid);
    return;
  }

  await openCoordinateDetailForm(player, targetUid);
}

/**
 * 座標削除の確認画面を開く（登録者本人またはホストのみ）。
 * @param {import("@minecraft/server").Player} player
 * @param {string} targetUid
 */
async function openDeleteConfirmForm(player, targetUid) {
  if (!isValidPlayer(player)) {
    return;
  }

  const records = getCoordinateRecords();
  const record = records.find((item) => item.uid === targetUid);
  if (!record) {
    sendPlayerMessage(player, "§c[座標共有] 指定された座標はすでに削除されています。");
    await openCoordinateListForm(player);
    return;
  }

  if (player.id !== record.creatorId && !isHostPlayer(player)) {
    sendPlayerMessage(player, "§c[座標共有] この座標を削除する権限がありません。");
    await openCoordinateDetailForm(player, targetUid);
    return;
  }

  const dimLabel = getDimensionLabel(record.dimensionId);
  const form = new ActionFormData()
    .title("座標削除の確認")
    .body(`座標「${record.name}」（${dimLabel}: ${record.x}, ${record.y}, ${record.z}）を削除しますか？`)
    .button("§c削除する")
    .button("キャンセル");

  const response = await showPlayerFormWithRetry(player, form);
  if (!response || response.canceled || response.selection === undefined) {
    if (response && response.cancelationReason === FormCancelationReason.UserClosed) {
      await openCoordinateDetailForm(player, targetUid);
    }
    return;
  }

  if (response.selection === 1) {
    await openCoordinateDetailForm(player, targetUid);
    return;
  }

  if (response.selection === 0) {
    const latestRecords = getCoordinateRecords();
    const target = latestRecords.find((item) => item.uid === targetUid);
    if (!target) {
      sendPlayerMessage(player, "§c[座標共有] 指定された座標はすでに削除されています。");
      await openCoordinateListForm(player);
      return;
    }
    if (player.id !== target.creatorId && !isHostPlayer(player)) {
      sendPlayerMessage(player, "§c[座標共有] この座標を削除する権限がありません。");
      await openCoordinateListForm(player);
      return;
    }

    const remaining = latestRecords.filter((item) => item.uid !== targetUid);
    if (!saveCoordinateRecords(remaining)) {
      sendPlayerMessage(player, "§c[座標共有] 座標データの削除保存に失敗しました。");
      await openCoordinateDetailForm(player, targetUid);
      return;
    }

    await openCoordinateListForm(player);
  }
}

/**
 * 共有座標の詳細・削除画面（3.3）を開く。
 * @param {import("@minecraft/server").Player} player
 * @param {string} targetUid
 */
async function openCoordinateDetailForm(player, targetUid) {
  if (!isValidPlayer(player)) {
    return;
  }

  const records = getCoordinateRecords();
  const record = records.find((item) => item.uid === targetUid);
  if (!record) {
    sendPlayerMessage(player, "§c[座標共有] 指定された座標はすでに削除されています。");
    await openCoordinateListForm(player);
    return;
  }

  const dimLabel = getDimensionLabel(record.dimensionId);
  let distanceLine = "別ディメンションのため距離計算不可";
  try {
    if (player.dimension?.id === record.dimensionId) {
      const px = Math.floor(player.location.x);
      const py = Math.floor(player.location.y);
      const pz = Math.floor(player.location.z);
      const distance = Math.round(Math.hypot(px - record.x, py - record.y, pz - record.z));
      distanceLine = `現在地からの距離: 約 ${distance}m`;
    }
  } catch {
    distanceLine = "別ディメンションのため距離計算不可";
  }

  const bodyLines = [
    `ディメンション: ${dimLabel}`,
    `座標: X: ${record.x}, Y: ${record.y}, Z: ${record.z}`,
    `登録者: ${record.creatorName}`,
    distanceLine
  ];

  const canManage = player.id === record.creatorId || isHostPlayer(player);
  const form = new ActionFormData().title(record.name).body(bodyLines.join("\n"));

  if (canManage) {
    form.button("名前を修正する");
    form.button("§cこの座標を削除する");
    form.button("一覧へ戻る");
  } else {
    form.button("一覧へ戻る");
  }

  const response = await showPlayerFormWithRetry(player, form);
  if (!response || response.canceled || response.selection === undefined) {
    if (response && response.cancelationReason === FormCancelationReason.UserClosed) {
      await openCoordinateListForm(player);
    }
    return;
  }

  if (canManage) {
    if (response.selection === 0) {
      await openEditCoordinateForm(player, record.uid);
      return;
    }
    if (response.selection === 1) {
      await openDeleteConfirmForm(player, record.uid);
      return;
    }
    if (response.selection === 2) {
      await openCoordinateListForm(player);
    }
    return;
  }

  if (response.selection === 0) {
    await openCoordinateListForm(player);
  }
}

/**
 * 座標共有のトップ画面：共有座標一覧（3.1）を開く。
 * @param {import("@minecraft/server").Player} player
 */
async function openCoordinateListForm(player) {
  if (!isValidPlayer(player)) {
    return;
  }

  const records = getCoordinateRecords();
  const maxTotal = getMaxTotal();
  const maxPerPlayer = getMaxPerPlayer();
  const totalCount = records.length;
  const myCount = records.filter((record) => record.creatorId === player.id).length;

  const bodyLines = [
    `登録数: ${totalCount} / ${maxTotal}`,
    `あなたの登録: ${myCount} / ${maxPerPlayer}`
  ];
  if (totalCount === 0) {
    bodyLines.push("※まだ座標が登録されていません。");
  }

  const form = new ActionFormData()
    .title("座標共有")
    .body(bodyLines.join("\n"))
    .button("§2＋ 現在地を新しく登録する");

  for (const record of records) {
    const dimLabel = getDimensionLabel(record.dimensionId);
    const label = `${record.name} [${dimLabel}] ${record.x}, ${record.y}, ${record.z}\n§7登録者: ${record.creatorName}`;
    form.button(label);
  }

  const response = await showPlayerFormWithRetry(player, form);
  if (!response || response.canceled || response.selection === undefined) {
    return;
  }

  if (response.selection === 0) {
    if (totalCount >= maxTotal) {
      sendPlayerMessage(
        player,
        `§c[座標共有] ワールド全体の登録上限（${maxTotal}）に達しているため、新しく登録できません。`
      );
      return;
    }
    if (myCount >= maxPerPlayer) {
      sendPlayerMessage(
        player,
        `§c[座標共有] あなたの登録上限（${maxPerPlayer}）に達しているため、新しく登録できません。`
      );
      return;
    }
    await openCreateCoordinateForm(player);
    return;
  }

  const selected = records[response.selection - 1];
  if (selected) {
    await openCoordinateDetailForm(player, selected.uid);
  }
}

/**
 * 多重起動を防ぎながら座標共有GUIを起動する。
 * @param {import("@minecraft/server").Player} player
 */
async function launchCoordinateShareGui(player) {
  if (!isValidPlayer(player) || activeGuiPlayers.has(player.id)) {
    return;
  }
  activeGuiPlayers.add(player.id);
  try {
    await openCoordinateListForm(player);
  } finally {
    activeGuiPlayers.delete(player.id);
  }
}

function isEnabled() {
  return true;
}

function setEnabled() {
  // 常時ON機能のため ON/OFF 切り替えは行わない
}

/**
 * 座標共有の個別設定フォームを開く（ホスト専用）。
 * @param {import("@minecraft/server").Player} player
 * @param {() => Promise<void>} onBack
 */
async function openSettingsForm(player, onBack) {
  if (!isHostPlayer(player)) {
    return;
  }

  const form = new ModalFormData()
    .title("座標共有 設定")
    .textField("ワールド全体の上限数", "1〜150の半角整数（初期値: 100）", {
      defaultValue: String(getMaxTotal())
    })
    .textField("1人あたりの上限数", "1〜100の半角整数（初期値: 20）", {
      defaultValue: String(getMaxPerPlayer())
    })
    .toggle("保存済みの全座標データをリセット（全削除）する", {
      defaultValue: false
    })
    .submitButton("保存して戻る");

  const response = await showFormWithRetry(player, form);
  if (!response || response.canceled || !response.formValues) {
    if (response && response.cancelationReason === FormCancelationReason.UserClosed && onBack) {
      await onBack();
    }
    return;
  }

  const maxTotalRaw = String(response.formValues[0] ?? "").trim();
  const maxPerPlayerRaw = String(response.formValues[1] ?? "").trim();
  const shouldReset = Boolean(response.formValues[2]);

  if (!/^\d+$/.test(maxTotalRaw)) {
    sendPlayerMessage(
      player,
      "§c[座標共有] ワールド全体の上限数は 1〜150 の半角整数で入力してください。"
    );
    return;
  }
  const parsedMaxTotal = Number(maxTotalRaw);
  if (
    !Number.isSafeInteger(parsedMaxTotal) ||
    parsedMaxTotal < MIN_MAX_TOTAL ||
    parsedMaxTotal > MAX_MAX_TOTAL
  ) {
    sendPlayerMessage(
      player,
      "§c[座標共有] ワールド全体の上限数は 1〜150 の半角整数で入力してください。"
    );
    return;
  }

  if (!/^\d+$/.test(maxPerPlayerRaw)) {
    sendPlayerMessage(
      player,
      "§c[座標共有] 1人あたりの上限数は 1〜100 の半角整数で入力してください。"
    );
    return;
  }
  const parsedMaxPerPlayer = Number(maxPerPlayerRaw);
  if (
    !Number.isSafeInteger(parsedMaxPerPlayer) ||
    parsedMaxPerPlayer < MIN_MAX_PER_PLAYER ||
    parsedMaxPerPlayer > MAX_MAX_PER_PLAYER
  ) {
    sendPlayerMessage(
      player,
      "§c[座標共有] 1人あたりの上限数は 1〜100 の半角整数で入力してください。"
    );
    return;
  }

  setNumberProp(MAX_TOTAL_KEY, parsedMaxTotal);
  setNumberProp(MAX_PER_PLAYER_KEY, parsedMaxPerPlayer);

  if (shouldReset) {
    setStringProp(LIST_JSON_KEY, "[]");
    sendPlayerMessage(
      player,
      "§a[座標共有] 設定を保存し、保存済みの全座標データをリセットしました。"
    );
  } else {
    sendPlayerMessage(player, "§a[座標共有] 設定を保存しました。");
  }

  if (onBack) {
    await onBack();
  }
}

/**
 * ルート設定メニュー用の1行サマリーを返す。
 * @returns {string}
 */
function getStatusSummary() {
  const totalCount = getCoordinateRecords().length;
  const maxTotal = getMaxTotal();
  return `・座標共有: 常時ON（登録数 ${totalCount}/${maxTotal} / 木の棒スニーク下向き右クリックで開く）`;
}

/**
 * 木の棒＋スニーク＋下向き（pitch >= 45）右クリックで座標共有GUIを起動する。
 * @param {unknown} player
 * @param {{ itemStack?: import("@minecraft/server").ItemStack, cancel: boolean }} event
 */
function handleStickDownwardTrigger(player, event) {
  if (!isValidPlayer(player)) {
    return;
  }

  let isSneaking = false;
  try {
    isSneaking = Boolean(player.isSneaking);
  } catch {
    isSneaking = false;
  }
  if (!isSneaking) {
    return;
  }

  const pitch = getPlayerPitch(player);
  if (pitch === undefined || pitch < STICK_DOWN_MIN_PITCH) {
    return;
  }

  if (!isHoldingStickInMainhand(player, event.itemStack)) {
    return;
  }

  // バニラ操作との競合を避けるため常にキャンセルする
  event.cancel = true;

  const nowTick = system.currentTick;
  const lastOpenTick = lastGuiOpenTickByPlayer.get(player.id);
  if (
    (typeof lastOpenTick === "number" && nowTick - lastOpenTick < GUI_OPEN_COOLDOWN_TICKS) ||
    activeGuiPlayers.has(player.id)
  ) {
    return;
  }

  lastGuiOpenTickByPlayer.set(player.id, nowTick);
  system.run(() => {
    void launchCoordinateShareGui(player);
  });
}

/**
 * 木の棒＋スニーク＋下向き右クリックの起動トリガーと離脱クリーンアップを初期化する。
 */
function init() {
  world.beforeEvents.playerInteractWithBlock.subscribe((event) => {
    handleStickDownwardTrigger(event.player, event);
  });

  world.beforeEvents.itemUse.subscribe((event) => {
    handleStickDownwardTrigger(event.source, event);
  });

  if (world.afterEvents.playerLeave && typeof world.afterEvents.playerLeave.subscribe === "function") {
    world.afterEvents.playerLeave.subscribe((event) => {
      const playerId = event.playerId;
      if (typeof playerId === "string" && playerId.length > 0) {
        lastGuiOpenTickByPlayer.delete(playerId);
        lastRegisterTickByPlayer.delete(playerId);
        activeGuiPlayers.delete(playerId);
      }
    });
  }
}

export const f04CoordinateShare = {
  id: "f04",
  title: "座標共有",
  alwaysOn: true,
  isEnabled,
  setEnabled,
  openSettingsForm,
  getStatusSummary,
  init
};
