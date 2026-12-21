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
