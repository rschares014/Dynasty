import type { Auction, DraftState, League, Team } from "./model.ts";
import { rookieDraftPicks } from "./draftBoard.ts";

export const canCompleteFreeAgentDraft = (draft: DraftState) =>
  !!draft.rookieComplete && !draft.rookieOpen && !draft.freeAgentOpen && !draft.auction && !draft.freeAgentComplete;

export const closeAuction = (auction: Auction, matchMinutes: number, now: number): Auction => {
  const topBid = auction.bids.length ? auction.topBid : { ...auction.topBid, amount: 1, years: 1 };
  const rightHolder = auction.matchTeamId || auction.rookiePickOwnerId;
  const matchingTeamId = rightHolder && rightHolder !== topBid.teamId ? rightHolder : "";
  return {
    ...auction,
    topBid,
    status: "matching",
    matchingTeamId,
    matchDeadline: now + (matchingTeamId ? matchMinutes * 60_000 : 0),
  };
};

export const auctionAward = (auction: Auction, now: number) => {
  if (auction.status !== "matching") throw new Error("The auction is not ready to be awarded.");
  if (auction.matchingTeamId && !auction.matchDecision && (auction.matchDeadline ?? 0) > now) {
    throw new Error("The matching window has not expired.");
  }
  const matched = auction.matchDecision === "matched";
  const teamId = matched ? auction.matchingTeamId : auction.topBid.teamId;
  if (!teamId) throw new Error("Winning team could not be found.");
  if (matched) {
    if (auction.matchOffer === undefined || auction.matchYears === undefined) {
      throw new Error("The matched contract is incomplete.");
    }
    return { teamId, salary: auction.matchOffer, years: auction.matchYears };
  }
  return {
    teamId,
    salary: auction.topBid.amount,
    years: auction.topBid.years ?? 1,
  };
};

export const advanceRookiePick = (draft: DraftState, teams: Team[], league: League): Partial<DraftState> => {
  const nextIndex = (draft.currentPickIndex ?? 0) + 1;
  if (nextIndex < (draft.pickOrder?.length ?? 0)) return { currentPickIndex: nextIndex };
  if (draft.round >= 3) return { currentPickIndex: nextIndex, rookieComplete: true, rookieOpen: false, freeAgentOpen: false };
  const round = draft.round + 1;
  return {
    round,
    pickOrder: rookieDraftPicks(teams, league.season, round, league).map((pick) => pick.ownerTeamId),
    currentPickIndex: 0,
  };
};
