import type { Player, Team } from "./model.ts";

export type ContractSort = "position" | "name" | "salary" | "years";

export const rosterPositionOrder: Player["position"][] = ["QB", "RB", "WR", "DB", "TE", "DEF", "K"];

export const contractPlayers = (
  teams: Team[], season: number, query: string, position: string,
  targetsOnly: boolean, targets: Record<string, boolean>, sort: ContractSort,
) => {
  const search = query.trim().toLowerCase();
  return teams.flatMap((team) => team.players
    .filter((player) => player.status !== "cut" && player.contractEndSeason >= season)
    .map((player) => ({ team, player })))
    .filter(({ team, player }) =>
      (position === "All" || player.position === position) &&
      (!targetsOnly || targets[player.id] === true) &&
      `${player.name} ${player.nflTeam} ${team.name}`.toLowerCase().includes(search))
    .sort((a, b) => {
      const primary = sort === "position" ? rosterPositionOrder.indexOf(a.player.position) - rosterPositionOrder.indexOf(b.player.position)
        : sort === "salary" ? b.player.salary - a.player.salary
          : sort === "years" ? b.player.yearsRemaining - a.player.yearsRemaining : 0;
      return primary || a.player.name.localeCompare(b.player.name) || a.team.name.localeCompare(b.team.name);
    });
};
