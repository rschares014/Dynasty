import { capUsed } from "./model.ts";
import type { DraftPick, League, Player, Team, Trade, TradePlayer } from "./model.ts";

export const tradePlayerDetails = (players: Player[]): TradePlayer[] => players.map(({ id, name, position, salary, yearsRemaining, contractEndSeason }) =>
  ({ id, name, position, salary, yearsRemaining, contractEndSeason }));

export const samePick = (a: DraftPick, b: DraftPick) =>
  a.season === b.season && a.round === b.round && a.originalTeamId === b.originalTeamId && a.ownerTeamId === b.ownerTeamId;

export const tradeAssetsAvailable = (team: Team, playerIds: string[], pickIndexes: number[], picks?: DraftPick[]) =>
  playerIds.every((id) => team.players.some((player) => player.id === id && player.status !== "cut")) &&
  (!pickIndexes.length || (!!picks && picks.length === pickIndexes.length &&
    picks.every((pick) => team.picks.some((current) => samePick(current, pick)) && pick.ownerTeamId === team.id)));

export const tradeCapProjection = (league: League, from: Team, to: Team, giveIds: string[], receiveIds: string[]) => {
  const outgoing = from.players.filter((player) => giveIds.includes(player.id));
  const incoming = to.players.filter((player) => receiveIds.includes(player.id));
  const fromAfter = { ...from, players: [...from.players.filter((player) => !giveIds.includes(player.id)), ...incoming] };
  const toAfter = { ...to, players: [...to.players.filter((player) => !receiveIds.includes(player.id)), ...outgoing] };
  return Array.from({ length: 5 }, (_, offset) => {
    const season = league.season + offset;
    const fromBefore = league.salaryCap - capUsed(from, season);
    const toBefore = league.salaryCap - capUsed(to, season);
    const fromSpace = league.salaryCap - capUsed(fromAfter, season);
    const toSpace = league.salaryCap - capUsed(toAfter, season);
    return { season, fromBefore, toBefore, fromSpace, toSpace, fromChange: fromSpace - fromBefore, toChange: toSpace - toBefore };
  });
};

export const tradeAvailable = (trade: Trade, from?: Team, to?: Team) =>
  !!from && !!to &&
  tradeAssetsAvailable(from, trade.givePlayerIds, trade.givePickIndexes, trade.givePicks) &&
  tradeAssetsAvailable(to, trade.receivePlayerIds, trade.receivePickIndexes, trade.receivePicks);

export const shouldRemoveTrade = (trade: Trade, season: number, advanceStartedAt: number) =>
  trade.status !== "accepted" &&
  (trade.season === undefined ? trade.createdAt <= advanceStartedAt : trade.season <= season);
