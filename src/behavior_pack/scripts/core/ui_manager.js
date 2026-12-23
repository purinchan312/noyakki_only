import { world, system, CommandPermissionLevel, EquipmentSlot } from "@minecraft/server";
import { ActionFormData, ModalFormData, FormCancelationReason } from "@minecraft/server-ui";
import { getCurrentDay } from "./storage.js";
import { assertHostOnly, ensureHostBootstrapped, isHostPlayer } from "./host_auth.js";
import { getFeatures } from "./feature_registry.js";

const CONFIG_COMMAND_NAMES = [
  "noyakki_only:config",
  "noyakki_only:nyconfig",
  "noyakki_only:ny"
];
const CONFIG_STICK_MAX_PITCH = -75;
const CONFIG_GUI_COOLDOWN_TICKS = 10;

const lastConfigGuiOpenTickByPlayer = new Map();
const activeConfigGuiPlayers = new Set();
let configTriggersRegistered = false;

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
 * UserBusy 時に 2 tick 間隔で最大 20 回リトライしつつフォームを表示する。
 * すべてのフォーム表示前にホスト権限を再確認する。
 * @param {import("@minecraft/server").Player} player
 * @param {ActionFormData | ModalFormData} form
 * @param {number} [maxRetries=20]
 * @param {number} [retryDelayTicks=2]
 */
export async function showFormWithRetry(player, form, maxRetries = 20, retryDelayTicks = 2) {
  if (!isHostPlayer(player)) {
    return undefined;
  }

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (!isHostPlayer(player)) {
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
 * 一括 ON/OFF 切替フォームを開く（ホスト専用）。
 * @param {import("@minecraft/server").Player} player
 */
export async function openBulkToggleForm(player) {
  if (!isHostPlayer(player)) {
    return;
  }

  const toggleableFeatures = getFeatures().filter((feature) => feature.alwaysOn !== true);
  if (toggleableFeatures.length === 0) {
    try {
      player.sendMessage("§c[のやっきー専用] ON/OFF 切替可能な機能モジュールが登録されていません。");
    } catch {
      // 送信失敗は無視
    }
    await openRootMenu(player);
    return;
  }

  const form = new ModalFormData().title("一括 ON/OFF 切替");

  for (const feature of toggleableFeatures) {
    form.toggle(`${feature.title} を有効にする`, {
      defaultValue: feature.isEnabled()
    });
  }
  form.submitButton("保存して戻る");

  const response = await showFormWithRetry(player, form);
  if (!response || response.canceled || !response.formValues) {
    if (response && response.cancelationReason === FormCancelationReason.UserClosed) {
      await openRootMenu(player);
    }
    return;
  }

  let changed = false;
  for (let i = 0; i < toggleableFeatures.length; i++) {
    const feature = toggleableFeatures[i];
    const nextEnabled = Boolean(response.formValues[i]);
    const beforeEnabled = feature.isEnabled();
    if (nextEnabled !== beforeEnabled) {
      feature.setEnabled(nextEnabled);
      if (feature.isEnabled() !== beforeEnabled) {
        changed = true;
      }
    }
  }

  try {
    player.sendMessage(
      changed
        ? "§a[のやっきー専用] 一括 ON/OFF 設定を保存しました。"
        : "§7[のやっきー専用] 設定に変更はありませんでした。"
    );
  } catch {
    // 送信失敗は無視
  }

  await openRootMenu(player);
}

/**
 * 親ウィンドウであるルート設定メニューを開く（ホスト専用）。
 * @param {import("@minecraft/server").Player} player
 */
export async function openRootMenu(player) {
  if (!isHostPlayer(player)) {
    return;
  }

  const features = getFeatures();
  const bodyLines = [`現在の経過日数: ${getCurrentDay()}日`];
  for (const feature of features) {
    bodyLines.push(feature.getStatusSummary());
  }

  const form = new ActionFormData()
    .title("のやっきー専用 設定")
    .body(bodyLines.join("\n"))
    .button("一括 ON/OFF 切替");

  for (const feature of features) {
    const label =
      feature.alwaysOn === true
        ? `${feature.title} [§a常時ON§r]`
        : feature.isEnabled()
          ? `${feature.title} [§aON§r]`
          : `${feature.title} [§7OFF§r]`;
    form.button(label);
  }

  const response = await showFormWithRetry(player, form);
  if (!response || response.canceled || response.selection === undefined) {
    return;
  }

  if (response.selection === 0) {
    await openBulkToggleForm(player);
    return;
  }

  const targetFeature = features[response.selection - 1];
  if (targetFeature && typeof targetFeature.openSettingsForm === "function") {
    await targetFeature.openSettingsForm(player, () => openRootMenu(player));
  }
}

/**
 * 有効なプレイヤーエンティティか判定する。
 * @param {unknown} player
 * @returns {boolean}
 */
function isValidPlayer(player) {
  return Boolean(player && player.isValid && player.typeId === "minecraft:player");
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
 * メインハンドに木の棒を保持しているか判定する。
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
 * 多重起動を防ぎながらルート設定メニューを開く（管理権限保持者専用）。
 * @param {import("@minecraft/server").Player} player
 */
async function launchConfigRootMenu(player) {
  if (!isHostPlayer(player) || activeConfigGuiPlayers.has(player.id)) {
    return;
  }
  activeConfigGuiPlayers.add(player.id);
  try {
    await openRootMenu(player);
  } finally {
    activeConfigGuiPlayers.delete(player.id);
  }
}

/**
 * 木の棒＋スニーク＋上向き（pitch <= -75）右クリックで設定画面を起動する。
 * 非権限者の場合は一切のメッセージ・効果音・キャンセルを行わず完全無反応とする。
 * @param {unknown} player
 * @param {{ itemStack?: import("@minecraft/server").ItemStack, cancel: boolean }} event
 */
function handleStickUpwardConfigTrigger(player, event) {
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
  if (pitch === undefined || pitch > CONFIG_STICK_MAX_PITCH) {
    return;
  }

  if (!isHoldingStickInMainhand(player, event.itemStack)) {
    return;
  }

  ensureHostBootstrapped(player);
  if (!isHostPlayer(player)) {
    return;
  }

  event.cancel = true;

  const nowTick = system.currentTick;
  const lastOpenTick = lastConfigGuiOpenTickByPlayer.get(player.id);
  if (
    (typeof lastOpenTick === "number" && nowTick - lastOpenTick < CONFIG_GUI_COOLDOWN_TICKS) ||
    activeConfigGuiPlayers.has(player.id)
  ) {
    return;
  }

  lastConfigGuiOpenTickByPlayer.set(player.id, nowTick);
  system.run(() => {
    void launchConfigRootMenu(player);
  });
}

/**
 * 設定コマンド群（/config, /nyconfig, /ny）および木の棒上向き起動トリガーを登録する。
 */
export function registerConfigCommand() {
  if (configTriggersRegistered) {
    return;
  }
  configTriggersRegistered = true;

  const handleConfigCommand = (origin) => {
    const guard = assertHostOnly(origin);
    if (!guard.ok) {
      return guard.result;
    }
    const hostPlayer = guard.player;
    system.run(() => {
      void launchConfigRootMenu(hostPlayer);
    });
    return guard.result;
  };

  system.beforeEvents.startup.subscribe((event) => {
    for (const commandName of CONFIG_COMMAND_NAMES) {
      event.customCommandRegistry.registerCommand(
        {
          name: commandName,
          description: "のやっきー専用アドオンの設定画面を開きます（管理者のみ利用可能）",
          permissionLevel: CommandPermissionLevel.Any,
          cheatsRequired: false
        },
        handleConfigCommand
      );
    }
  });

  world.beforeEvents.itemUse.subscribe((event) => {
    handleStickUpwardConfigTrigger(event.source, event);
  });

  world.beforeEvents.playerInteractWithBlock.subscribe((event) => {
    handleStickUpwardConfigTrigger(event.player, event);
  });

  if (world.afterEvents.playerLeave && typeof world.afterEvents.playerLeave.subscribe === "function") {
    world.afterEvents.playerLeave.subscribe((event) => {
      const playerId = event.playerId;
      if (typeof playerId === "string" && playerId.length > 0) {
        lastConfigGuiOpenTickByPlayer.delete(playerId);
        activeConfigGuiPlayers.delete(playerId);
      }
    });
  }
}
