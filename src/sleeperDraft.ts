import type { DraftPick, DraftState } from "./model.ts";

export type SleeperDraft = {
  draft_id: string;
  season: string;
  type: string;
  draft_order?: Record<string, number> | null;
  slot_to_roster_id?: Record<string, number> | null;
  settings?: { rounds?: number };
};

type TradedPick = { round: number; roster_id: number; owner_id: number };

export const canSyncCurrentDraft = (draft: DraftState) =>
  !draft.auction && draft.round === 1 && (draft.currentPickIndex ?? 0) === 0 &&
  !draft.rookieComplete && !(draft.awardedPlayers ?? []).some((award) => award.rookiePick);

export const currentSleeperDraft = (drafts: SleeperDraft[], season: number): SleeperDraft => {
  const matches = drafts.filter((draft) => Number(draft.season) === season);
  if (matches.length !== 1) throw new Error(`Expected one Sleeper draft for ${season}; found ${matches.length}.`);
  const draft = matches[0];
  if (!draft.draft_id || (draft.type !== "linear" && draft.type !== "snake")) {
    throw new Error("The Sleeper draft must have a set linear or snake draft order.");
  }
  if (draft.settings?.rounds !== undefined && draft.settings.rounds < 3) {
    throw new Error("The Sleeper draft must have at least three rounds.");
  }
  return draft;
};

export const sleeperCurrentPicks = (
  draft: SleeperDraft,
  teamByRoster: Map<number, string>,
  teamByUser: Map<string, string>,
  trades: TradedPick[],
  season: number,
) => {
  if (draft.type !== "linear" && draft.type !== "snake") throw new Error("Unsupported Sleeper draft type.");
  const order: Record<string, number> = {};
  const slots = draft.slot_to_roster_id && Object.keys(draft.slot_to_roster_id).length
    ? Object.entries(draft.slot_to_roster_id).map(([slot, roster]) => [Number(slot), teamByRoster.get(roster)] as const)
    : Object.entries(draft.draft_order ?? {}).map(([user, slot]) => [slot, teamByUser.get(user)] as const);
  for (const [slot, teamId] of slots) {
    if (!teamId || !Number.isInteger(slot) || slot < 1 || slot > teamByRoster.size || order[teamId] !== undefined || Object.values(order).includes(slot)) {
      throw new Error("Sleeper draft slots could not be matched uniquely to every team.");
    }
    order[teamId] = slot;
  }
  if (slots.length !== teamByRoster.size) throw new Error("Sleeper draft order is not set for every team.");

  const picks = new Map<string, DraftPick[]>();
  for (const teamId of teamByRoster.values()) {
    picks.set(teamId, [1, 2, 3].map((round) => ({ season, round, originalTeamId: teamId, ownerTeamId: teamId })));
  }
  const seen = new Set<string>();
  for (const trade of trades) {
    if (!Number.isInteger(trade.round) || trade.round < 1 || trade.round > 3) continue;
    const originalTeamId = teamByRoster.get(trade.roster_id);
    const ownerTeamId = teamByRoster.get(trade.owner_id);
    const key = `${trade.round}:${trade.roster_id}`;
    if (!originalTeamId || !ownerTeamId || seen.has(key)) throw new Error("Sleeper traded picks could not be matched uniquely to league teams.");
    seen.add(key);
    const originalPicks = picks.get(originalTeamId)!;
    const index = originalPicks.findIndex((pick) => pick.round === trade.round && pick.originalTeamId === originalTeamId);
    const [pick] = originalPicks.splice(index, 1);
    picks.get(ownerTeamId)!.push({ ...pick, ownerTeamId });
  }
  const orderType: "linear" | "snake" = draft.type;
  return { order, picks, orderType };
};
