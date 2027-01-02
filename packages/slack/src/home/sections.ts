import { accessSection } from "./access.js";
import { aiModeSection } from "./ai-mode.js";
import { autoTopUpSection } from "./auto-top-up.js";
import { brandSection } from "./brand.js";
import { connectionsSection } from "./connections.js";
import { instructionsSection } from "./instructions.js";
import { introSection } from "./intro.js";
import type { HomeLearning } from "./intro.js";
import { modelKeySection } from "./keys.js";
import { learningSection } from "./learning.js";
import { memorySection } from "./memory.js";
import { modelSection } from "./model.js";
import { receiptsSection } from "./receipts.js";
import { schedulesSection } from "./schedules.js";
import { spendSection } from "./spend.js";
import type { HomeState } from "./types.js";
import { HOME_BLOCK_LIMIT, blockCount } from "./view.js";
import type { HomeSection } from "./view.js";

/** Intro, then settings. Members get read-only sections. Memory shrinks to fit the view. */
export function homeSections(
  state: HomeState,
  mascotUrl: string,
  learning?: HomeLearning,
): HomeSection[] {
  const { isAdmin, aiMode, modelKeys, whoMayUse } = state;
  // Self-host models always run on the deployment's own keys.
  const ownKeys = aiMode === undefined || aiMode.mode === "own";
  const sections = [
    introSection(mascotUrl, learning),
    ...(state.schedules ? [schedulesSection(state.schedules)] : []),
    ...(isAdmin && learning?.channels ? [learningSection(learning.channels)] : []),
    // On hosted, the keys sit under the own-key switch, for the admins who can flip it.
    ...(aiMode ? [aiModeSection(aiMode, isAdmin, modelKeys)] : []),
    modelSection(state.model, isAdmin, ownKeys, aiMode !== undefined),
    ...(modelKeys && !aiMode ? [modelKeySection(modelKeys, isAdmin)] : []),
    instructionsSection(state.instructions, isAdmin),
    ...(isAdmin && state.brand ? [brandSection(state.brand)] : []),
    ...(isAdmin && whoMayUse?.editable ? [accessSection(whoMayUse)] : []),
    connectionsSection(state.connections, isAdmin),
    spendSection(state.spend, isAdmin),
    ...(isAdmin && state.autoTopUp ? [autoTopUpSection(state.autoTopUp)] : []),
    ...(state.receipts ? [receiptsSection(state.receipts)] : []),
  ];
  const room = HOME_BLOCK_LIMIT - blockCount(sections);
  return [...sections, memorySection(state.memory, isAdmin, room)];
}
