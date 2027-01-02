import type { DraftPick, DraftState, League, Team } from "./model.ts";

export const fallbackRookieDraftOrder = (teams: Team[]) => [
  ...teams.filter((team) => !team.isPlayoffTeam).sort((a, b) => a.maxPF - b.maxPF),
  ...teams.filter((team) => team.isPlayoffTeam).sort((a, b) => a.maxPF - b.maxPF),
];

export const rookieDraftPicks = (teams: Team[], season: number, round: number, league: League): DraftPick[] => {
  const hasSleeperOrder = teams.some((team) => league.sleeperDraftOrder?.[team.id] !== undefined);
  const originalTeams = hasSleeperOrder
    ? [...teams].sort((a, b) =>
      (league.sleeperDraftOrder?.[a.id] ?? Number.MAX_SAFE_INTEGER) -
        (league.sleeperDraftOrder?.[b.id] ?? Number.MAX_SAFE_INTEGER) ||
      a.id.localeCompare(b.id),
    )
    : fallbackRookieDraftOrder(teams);
  if (hasSleeperOrder && league.sleeperDraftOrderType === "snake" && round % 2 === 0) originalTeams.reverse();
  const picks = teams.flatMap((team) => team.picks);
  return originalTeams.flatMap((originalTeam) => {
    const pick = picks.find((item) =>
      item.season === season && item.round === round && item.originalTeamId === originalTeam.id,
    );
    return pick ? [pick] : [];
  });
};

// Returns the saved turn order to write after a pick change, or null if it is unaffected.
export const pickOrderAfterChange = (before: Team[], after: Team[], league: League, draft: DraftState) => {
  const slots = (teams: Team[], round: number) =>
    rookieDraftPicks(teams, league.season, round, league).map((pick) => `${pick.originalTeamId}:${pick.ownerTeamId}`);
  const nominated = draft.auction?.kind === "rookie" ? 1 : 0;
  for (let round = 1; round <= (draft.rookieComplete ? 3 : draft.round); round += 1) {
    const previous = slots(before, round);
    const next = slots(after, round);
    const used = draft.rookieComplete || round < draft.round
      ? Math.max(previous.length, next.length)
      : (draft.currentPickIndex ?? 0) + nominated;
    if (previous.slice(0, used).join() !== next.slice(0, used).join()) {
      throw new Error("That pick has already been used or is on the block. Reset the draft to change it.");
    }
  }
  const saved = draft.pickOrder ?? [];
  if (draft.rookieComplete || !saved.length) return null;
  const previous = rookieDraftPicks(before, league.season, draft.round, league);
  const next = rookieDraftPicks(after, league.season, draft.round, league);
  if (previous.length !== next.length || saved.length !== next.length) return next.map((pick) => pick.ownerTeamId);
  return saved.map((ownerId, index) =>
    previous[index].ownerTeamId === next[index].ownerTeamId ? ownerId : next[index].ownerTeamId);
};

export const rookieDraftBoard = (teams: Team[], league: League, draft: DraftState) =>
  [1, 2, 3].map((round) => {
    const picks = rookieDraftPicks(teams, league.season, round, league);
    const awards = (draft.awardedPlayers ?? []).filter((award) => award.rookiePick?.round === round);
    const slots = Math.max(10, teams.length, picks.length, ...awards.map((award) => (award.rookiePick?.index ?? -1) + 1));
    return Array.from({ length: slots }, (_, index) => {
      const award = awards.find((item) => item.rookiePick?.index === index);
      const completed = draft.rookieComplete || round < draft.round ||
        (round === draft.round && index < (draft.currentPickIndex ?? 0));
      return {
        round,
        index,
        ownerTeamId: award?.rookiePick?.ownerTeamId ??
          (round === draft.round ? draft.pickOrder?.[index] : undefined) ?? picks[index]?.ownerTeamId,
        player: award?.player,
        completed: !!completed && (!!picks[index] || !!award || (round === draft.round && !!draft.pickOrder?.[index])),
      };
    });
  });
