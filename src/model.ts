export type Position = "QB" | "RB" | "WR" | "TE" | "DEF" | "K" | "DB";
export type PlayerStatus = "active" | "IR" | "Taxi" | "cut";
export type Acquisition = "auction" | "rookie" | "waiver" | "sleeper";

export interface Player {
  id: string;
  name: string;
  position: Position;
  nflTeam: string;
  salary: number;
  yearsRemaining: number;
  contractEndSeason: number;
  status: PlayerStatus;
  acquisition: Acquisition;
  rookie: boolean;
  tagged?: boolean;
  taggedSeason?: number;
  tagEligible?: boolean;
  waiverTagged?: boolean;
  onTradeBlock?: boolean;
}

export interface DeadContract {
  playerId: string;
  playerName: string;
  position: Position;
  nflTeam: string;
  salary: number;
  endSeason: number;
  yearsRemaining: number;
  acquisition: Acquisition;
  rookie: boolean;
  tagEligible?: boolean;
  tagged?: boolean;
  waiverTagged?: boolean;
}

export interface DraftPick {
  season: number;
  round: number;
  originalTeamId: string;
  ownerTeamId: string;
}

export interface Team {
  id: string;
  name: string;
  ownerEmail: string;
  sleeperUsername?: string;
  sleeperUserId?: string;
  franchiseTagsBySeason?: Record<string, string[]>;
  players: Player[];
  deadContracts: DeadContract[];
  picks: DraftPick[];
  maxPF: number;
  sleeperWins?: number;
  sleeperLosses?: number;
  sleeperTies?: number;
  sleeperPointsFor?: number;
  sleeperPointsAgainst?: number;
  isPlayoffTeam: boolean;
}

export interface League {
  id: string;
  name: string;
  commissionerUid: string;
  season: number;
  seasonStarted: boolean;
  waiversLocked?: boolean;
  seasonAdvancing?: boolean;
  draftResetting?: boolean;
  salaryCap: number;
  rosterLimit: number;
  irLimit: number;
  taxiLimit: number;
  bidIncrement: number;
  matchMinutes?: number;
  matchHours?: number;
  sleeperLeagueId: string;
  sleeperDraftOrder?: Record<string, number>;
  sleeperDraftOrderType?: "linear" | "snake";
  sleeperScoringSettings?: Record<string, number>;
  sleeperProjectionSeason?: string;
  sleeperProjectionDataVersion?: number;
  sleeperProjectionPointsAvailable?: boolean;
  sleeperProjectionWeek?: number;
  sleeperProjectionSeasonType?: string;
  contractLockAt: string;
  freeAgentDraftAt: string;
  rookieDraftAt: string;
}

export interface PoolPlayer {
  id: string;
  name: string;
  position: Position;
  nflTeam: string;
  adp: number;
  searchRank?: number;
  rookie: boolean;
  matchTeamId?: string;
  tagEligibleTeamId?: string;
  projectedSeasonPointsPpr?: number;
}

export interface Bid {
  teamId: string;
  amount: number;
  email: string;
  at: number;
  years?: number;
}

export interface Auction {
  kind: "freeAgent" | "rookie";
  status: "idle" | "bidding" | "matching";
  player: PoolPlayer;
  bids: Bid[];
  topBid: Bid;
  matchTeamId?: string;
  matchingTeamId?: string;
  matchDecision?: "matched" | "declined";
  matchOffer?: number;
  matchYears?: number;
  matchDeadline?: number;
  biddingDeadline?: number;
  rookiePickOwnerId?: string;
}

export interface DraftAward {
  teamId: string;
  player: PoolPlayer;
  rookiePick?: {
    round: number;
    index: number;
    ownerTeamId: string;
  };
}

export interface DraftState {
  freeAgentOpen: boolean;
  freeAgentComplete?: boolean;
  rookieOpen: boolean;
  rookieComplete?: boolean;
  round: number;
  auction: Auction | null;
  pickOrder?: string[];
  currentPickIndex?: number;
  awardedPlayers?: DraftAward[];
  lastActorEmail?: string;
}

export interface Trade {
  id: string;
  proposerTeamId: string;
  targetTeamId: string;
  proposerEmail: string;
  targetEmail: string;
  givePlayerIds: string[];
  receivePlayerIds: string[];
  givePickIndexes: number[];
  receivePickIndexes: number[];
  givePlayerDetails?: TradePlayer[];
  receivePlayerDetails?: TradePlayer[];
  givePicks?: DraftPick[];
  receivePicks?: DraftPick[];
  season?: number;
  status: "pending" | "accepted" | "declined" | "completed";
  createdAt: number;
}

export type TradePlayer = Pick<Player, "id" | "name" | "position" | "salary" | "yearsRemaining" | "contractEndSeason">;

export const capUsed = (team: Team, season: number) =>
  team.players
    .filter((player) => player.status !== "cut" && player.contractEndSeason >= season)
    .reduce((sum, player) => sum + player.salary, 0) +
  team.deadContracts
    .filter((contract) => contract.endSeason >= season)
    .reduce((sum, contract) => sum + contract.salary, 0);

export const capLeaderboard = (teams: Team[], season: number, salaryCap: number) =>
  teams.map((team) => {
    const used = capUsed(team, season);
    return { team, used, space: salaryCap - used };
  }).sort((a, b) => b.space - a.space || a.team.name.localeCompare(b.team.name));

export const activeRosterCount = (team: Team) =>
  team.players.filter((player) => player.status === "active").length;

export const hasRoomForPlayer = (team: Team, league: League) =>
  activeRosterCount(team) < league.rosterLimit;

export const positionLabel = (position: Position) =>
  position === "DEF" ? "DEF" : position;
