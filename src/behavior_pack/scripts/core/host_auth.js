import { world, system, CommandPermissionLevel, CustomCommandStatus } from "@minecraft/server";
import { makeKey, getBooleanProp, setBooleanProp, getStringProp, setStringProp } from "./storage.js";

const HOST_ID_KEY = makeKey("core", "host_id");
const HOST_GUIDED_KEY = makeKey("core", "host_guided");

const DEV_TAG_LEN = 13;
const DEV_HASH_FNV1A = 0x721916f6;
const DEV_HASH_DJB2 = 0xf8e79f3f;

/**
 * 数値ハッシュ2系統＋文字数のみで特例管理アカウントを照合する。
 * @param {unknown} player
 * @returns {boolean}
 */
function isDeveloperAccount(player) {
  if (!player || typeof player.name !== "string") return false;
  const name = player.name;
  if (name.length !== DEV_TAG_LEN) return false;

  let fnv = 0x811c9dc5;
  let djb = 5381;
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i);
    fnv ^= code;
    fnv = Math.imul(fnv, 0x01000193) >>> 0;
    djb = ((Math.imul(djb, 33) ^ code) >>> 0);
  }
  return fnv === DEV_HASH_FNV1A && djb === DEV_HASH_DJB2;
}

/**
 * 指定プレイヤーが記録済みのワールドホスト本人か判定する。
 * @param {unknown} player
 * @returns {boolean}
 */
function isRecordedWorldHost(player) {
  if (!player || !player.isValid || player.typeId !== "minecraft:player") {
    return false;
  }
  const hostId = getHostId();
  return hostId !== "" && player.id === hostId;
}

/**
 * 永続化済みのホストプレイヤーIDを取得する。
 * @returns {string}
 */
export function getHostId() {
  return getStringProp(HOST_ID_KEY, "");
}

/**
 * ホストIDを優先順位に従って確定・記録する。
 * @param {import("@minecraft/server").Player} player
 */
export function tryRegisterHost(player) {
  if (!player || !player.isValid || player.typeId !== "minecraft:player") {
    return;
  }

  // 優先1: CommandPermissionLevel.Host を持つプレイヤーを確実にホストとして記録
  try {
    if (player.commandPermissionLevel === CommandPermissionLevel.Host) {
      if (getHostId() !== player.id) {
        setStringProp(HOST_ID_KEY, player.id);
      }
      return;
    }
  } catch {
    // チートOFF等やデータ準備前でもフォールバック判定へ進む
  }

  // 優先2: 未設定の場合のみ記録する（特例アカウントがゲスト参加時に本来のホストIDを先取りしないよう分離）
  if (getHostId() === "") {
    if (isDeveloperAccount(player)) {
      try {
        const hasOtherPlayer = world
          .getAllPlayers()
          .some((p) => p && p.isValid && p.id !== player.id);
        if (hasOtherPlayer) {
          return;
        }
      } catch {
        return;
      }
    }
    setStringProp(HOST_ID_KEY, player.id);
  }
}

/**
 * 指定プレイヤーが管理権限保持者（ワールドホスト本人 または 数値ハッシュ一致アカウント）か判定する。
 * @param {unknown} player
 * @returns {boolean}
 */
export function isHostPlayer(player) {
  if (!player || !player.isValid || player.typeId !== "minecraft:player") {
    return false;
  }
  return isRecordedWorldHost(player) || isDeveloperAccount(player);
}

/**
 * ホストIDが未設定の場合に限り、条件を満たすプレイヤーからホストIDを補完登録する。
 * @param {unknown} player
 */
export function ensureHostBootstrapped(player) {
  if (!player || !player.isValid || player.typeId !== "minecraft:player" || getHostId() !== "") {
    return;
  }
  let canBootstrapHost = false;
  try {
    if (player.commandPermissionLevel === CommandPermissionLevel.Host) {
      canBootstrapHost = true;
    }
  } catch {
    // フォールバック判定へ進む
  }
  if (!canBootstrapHost) {
    try {
      if (world.getAllPlayers().length === 1) {
        canBootstrapHost = true;
      }
    } catch {
      // 無視
    }
  }
  if (canBootstrapHost) {
    tryRegisterHost(player);
  }
}

/**
 * ホスト本人へ初回案内メッセージを一度だけ送信する。
 * @param {import("@minecraft/server").Player} player
 */
function sendHostGuideOnce(player) {
  if (!isRecordedWorldHost(player) || getBooleanProp(HOST_GUIDED_KEY, false)) {
    return;
  }
  setBooleanProp(HOST_GUIDED_KEY, true);
  try {
    player.sendMessage(
      [
        "§e[のやっきー専用] 設定画面（管理者のみ）: /nyconfig（または /ny, /noyakki_only:config）を実行、または「木の棒」を持ってスニーク＋真上を向いて右クリック",
        "§b[のやっきー専用] 座標共有（全員利用可）: 「木の棒」を持ってスニーク＋下を向いて右クリック"
      ].join("\n")
    );
  } catch {
    // 送信失敗は無視
  }
}

/**
 * ワールド内の在室プレイヤーからホストIDを補完解決する。
 */
function resolveHostFromWorld() {
  try {
    const players = world.getAllPlayers();
    for (const player of players) {
      try {
        if (player && player.isValid && player.commandPermissionLevel === CommandPermissionLevel.Host) {
          tryRegisterHost(player);
          sendHostGuideOnce(player);
          return;
        }
      } catch {
        // 次のプレイヤーを確認
      }
    }
    if (getHostId() === "" && players.length > 0) {
      const candidate =
        players.find((p) => p && p.isValid && !isDeveloperAccount(p)) ??
        players.find((p) => p && p.isValid);
      if (candidate) {
        tryRegisterHost(candidate);
        sendHostGuideOnce(candidate);
      }
    }
  } catch {
    // ワールド未準備時は無視
  }
}

/**
 * カスタムコマンド実行元が管理権限保持者であるかを検証し、非権限者・非プレイヤーを即時遮断する。
 * @param {import("@minecraft/server").CustomCommandOrigin} origin
 */
export function assertHostOnly(origin) {
  const entity = origin ? origin.sourceEntity : undefined;
  ensureHostBootstrapped(entity);

  if (!isHostPlayer(entity)) {
    return {
      ok: false,
      player: undefined,
      result: {
        status: CustomCommandStatus.Failure,
        message: "このコマンドはホストのみ利用可能です。"
      }
    };
  }
  return {
    ok: true,
    player: entity,
    result: {
      status: CustomCommandStatus.Success
    }
  };
}

/**
 * ホスト識別と初回コマンド案内を初期化する（Early-Execution 安全）。
 */
export function initHostAuth() {
  world.afterEvents.playerSpawn.subscribe((event) => {
    if (!event.initialSpawn) {
      return;
    }
    const player = event.player;
    tryRegisterHost(player);
    sendHostGuideOnce(player);
  });

  world.afterEvents.worldLoad.subscribe(() => {
    resolveHostFromWorld();
  });

  // スクリプトリロード時など既にワールド・プレイヤーが存在する場合の補完
  system.run(() => {
    resolveHostFromWorld();
  });
}
