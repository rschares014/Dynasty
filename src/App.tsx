import { useEffect, useMemo, useRef, useState } from "react";
import type { Dispatch, FormEvent, SetStateAction } from "react";
import {
  collection, deleteDoc, deleteField, doc, getDoc, getDocs, limit, onSnapshot, orderBy,
  query as firestoreQuery, runTransaction, setDoc, startAfter, updateDoc, where, writeBatch,
} from "firebase/firestore";
import type { DocumentData, QueryDocumentSnapshot, Unsubscribe } from "firebase/firestore";
import {
  createUserWithEmailAndPassword, onAuthStateChanged, signInWithEmailAndPassword,
  signOut,
} from "firebase/auth";
import type { User } from "firebase/auth";
import {
  Activity, ArrowLeftRight, Award, CalendarDays, Check, ChevronDown, CircleDollarSign,
  ClipboardList, Crown, LogOut, Plus, RefreshCw, Search, Settings, Shield, Star,
  Trash2, Users, X,
} from "lucide-react";
import { auth, db, firebaseConfigured } from "./firebase";
import {
  activeRosterCount, capLeaderboard, capUsed, hasRoomForPlayer,
} from "./model";
import type { DraftPick, DraftState, League, Player, PlayerStatus, PoolPlayer, Team, Trade } from "./model";
import { fallbackRookieDraftOrder, pickOrderAfterChange, rookieDraftBoard, rookieDraftPicks } from "./draftBoard";
import { advanceRookiePick, auctionAward, canCompleteFreeAgentDraft, closeAuction } from "./auction";
import { contractPlayers, contractsCsv, rosterPositionOrder } from "./contracts";
import type { ContractSort } from "./contracts";
import { samePick, shouldRemoveTrade, tradeAssetsAvailable, tradeAvailable, tradeCapProjection, tradePlayerDetails } from "./tradeDetails";
import { findSleeperMatches, normalizePlayerName, normalizeTeamName, parseContractCsv } from "./csvImport";
import type { ContractCsvRow, SleeperMatchRecord } from "./csvImport";
import { canSyncCurrentDraft, currentSleeperDraft, sleeperCurrentPicks } from "./sleeperDraft";
import type { SleeperDraft } from "./sleeperDraft";

type Tab = "overview" | "team" | "contracts" | "draft" | "market" | "trades" | "commissioner";
type Member = { role: "owner" | "commissioner"; email: string };
type SleeperPlayerData = {
  full_name?: string;
  first_name?: string;
  last_name?: string;
  position?: string;
  team?: string;
  search_rank?: number;
  years_exp?: number;
  status?: string;
};
type SleeperProjectionData = { pts_ppr?: number; adp_ppr?: number };
type SleeperLeagueUser = { user_id: string; username?: string; display_name?: string };
type SleeperLeagueRoster = {
  roster_id: number;
  owner_id: string;
  players?: string[];
  reserve?: string[];
  taxi?: string[];
  settings?: {
    wins?: number;
    losses?: number;
    ties?: number;
    fpts?: number;
    fpts_decimal?: number;
    fpts_against?: number;
    fpts_against_decimal?: number;
    ppts?: number;
    ppts_decimal?: number;
  };
};
type SleeperLeagueData = { scoring_settings?: Record<string, unknown> | null };
type SleeperTradedPick = {
  season: string;
  round: number;
  roster_id: number;
  owner_id: number;
};
type SleeperTransaction = {
  type: string;
  status: string;
  created: number;
  adds?: Record<string, number | null> | null;
  settings?: { waiver_bid?: number | null };
};
type PoolSort = "adp" | "ppr";
const sleeperPoolDataVersion = 2;
const positions = ["QB", "RB", "WR", "TE", "DEF", "K", "DB"] as const;
const emptyDraft: DraftState = { freeAgentOpen: false, freeAgentComplete: false, rookieOpen: false, rookieComplete: false, round: 1, auction: null, pickOrder: [], currentPickIndex: 0, awardedPlayers: [] };
const sleeperPlayerCacheTtl = 6 * 60 * 60 * 1000;
const poolPageSize = 100;
let sleeperPlayerCache: { expiresAt: number; players: Record<string, SleeperPlayerData> } | null = null;
const leagueCode = (value: string) => value.trim().toUpperCase().replace(/[^A-Z0-9-]/g, "").slice(0, 20);
const emailKey = (email: string) => email.trim().toLowerCase();
const findSleeperUser = (users: SleeperLeagueUser[], team: Team) => {
  const savedUserId = team.sleeperUserId?.trim();
  const configuredValue = team.sleeperUsername?.trim();
  const directMatch = (savedUserId ? users.find((user) => user.user_id === savedUserId) : undefined)
    ?? (configuredValue ? users.find((user) => user.user_id === configuredValue) : undefined)
    ?? (configuredValue ? users.find((user) => emailKey(user.username ?? "") === emailKey(configuredValue)) : undefined);
  if (directMatch || !configuredValue) return directMatch;
  const displayNameMatches = users.filter((user) =>
    emailKey(user.display_name ?? "") === emailKey(configuredValue),
  );
  return displayNameMatches.length === 1 ? displayNameMatches[0] : undefined;
};
const sleeperPlayerName = (player: SleeperPlayerData) =>
  player.full_name?.trim() || [player.first_name, player.last_name].filter(Boolean).join(" ").trim();
const sortByProjection = (players: PoolPlayer[]) =>
  players.sort((a, b) => {
    const aPoints = a.projectedSeasonPointsPpr;
    const bPoints = b.projectedSeasonPointsPpr;
    if (typeof aPoints !== "number") return typeof bPoints !== "number" ? a.name.localeCompare(b.name) : 1;
    if (typeof bPoints !== "number") return -1;
    return bPoints - aPoints || a.name.localeCompare(b.name);
  });
const playerAdp = (player: PoolPlayer) =>
  player.adp < 999 ? player.adp : player.searchRank ?? player.adp;
const displayAdp = (rank: number) => rank <= 5000 ? rank : "—";
const money = (amount: number) => `$${amount.toLocaleString()}`;
const validSleeperNumber = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;
const sleeperPoints = (whole: unknown, decimal: unknown) => {
  const wholeValue = validSleeperNumber(whole);
  return wholeValue === undefined
    ? undefined
    : wholeValue + (validSleeperNumber(decimal) ?? 0) / 100;
};
const sleeperScoringSettings = (value: unknown): Record<string, number> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.entries(value).reduce<Record<string, number>>((settings, [key, scoring]) => {
    const numericValue = validSleeperNumber(scoring);
    if (numericValue !== undefined) settings[key] = numericValue;
    return settings;
  }, {});
};
const formatPoints = (value: number | undefined) =>
  value === undefined ? "—" : value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const localDateKey = (date = new Date()) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
const capChangeText = (change: number) => `${change > 0 ? "+" : change < 0 ? "-" : ""}${money(Math.abs(change))}`;
const errorText = (error: unknown) => {
  if (error && typeof error === "object" && "code" in error) {
    const code = String(error.code);
    if (code === "resource-exhausted" || code === "QuotaExceededError") {
      return "Firestore quota exceeded. Wait for the daily quota to reset or upgrade the Firebase plan.";
    }
  }
  return error instanceof Error ? error.message : "Something went wrong.";
};
const idOf = (value: string) => value.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 48);
const marketPositions: Player["position"][] = ["QB", "RB", "WR", "TE", "DEF", "K"];
const rookieDraftOrder = (teams: Team[], season: number, round: number, league: League) =>
  rookieDraftPicks(teams, season, round, league).map((pick) => pick.ownerTeamId);
const maxAnnualSalary = (team: Team, league: League, term: number) => {
  const years = Number.isFinite(term) ? Math.floor(Math.max(1, Math.min(5, term))) : 1;
  return Math.max(0, Math.min(...Array.from({ length: years }, (_, offset) =>
    league.salaryCap - capUsed(team, league.season + offset),
  )));
};
const fetchSleeperPlayers = async () => {
  if (sleeperPlayerCache && sleeperPlayerCache.expiresAt > Date.now()) return sleeperPlayerCache.players;
  const response = await fetch("https://api.sleeper.app/v1/players/nfl");
  if (!response.ok) throw new Error(`Sleeper player lookup failed (${response.status}).`);
  const players = await response.json() as Record<string, SleeperPlayerData>;
  sleeperPlayerCache = { expiresAt: Date.now() + sleeperPlayerCacheTtl, players };
  return players;
};

function useAuthUser() {
  const [user, setUser] = useState<User | null>(null);
  useEffect(() => {
    if (!auth) return;
    return onAuthStateChanged(auth, setUser);
  }, []);
  return user;
}

export function App() {
  const user = useAuthUser();
  const [leagueId, setLeagueId] = useState(localStorage.getItem("dynasty-league") ?? "");
  const [league, setLeague] = useState<League | null>(null);
  const [member, setMember] = useState<Member | null>(null);
  const [teams, setTeams] = useState<Team[]>([]);
  const [poolPages, setPoolPages] = useState<PoolPlayer[][]>([]);
  const [poolHasMore, setPoolHasMore] = useState(false);
  const [poolLoading, setPoolLoading] = useState(false);
  const [poolLoadingMore, setPoolLoadingMore] = useState(false);
  const [draft, setDraft] = useState<DraftState>(emptyDraft);
  const [trades, setTrades] = useState<Trade[]>([]);
  const [watchlist, setWatchlist] = useState<Record<string, string>>({});
  const [tradeTargets, setTradeTargets] = useState<Record<string, boolean>>({});
  const [tab, setTab] = useState<Tab>("overview");
  const [commissionerMode, setCommissionerMode] = useState(true);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const poolPageCursors = useRef<Array<QueryDocumentSnapshot<DocumentData> | null>>([]);
  const poolPageUnsubscribes = useRef<Unsubscribe[]>([]);
  const poolFirstPageLoaded = useRef(false);
  const poolLoadingMoreRef = useRef(false);

  const email = emailKey(user?.email ?? "");
  const isCommissioner = member?.role === "commissioner";
  const commissioner = isCommissioner && commissionerMode;
  const myTeam = teams.find((team) => emailKey(team.ownerEmail) === email) ?? null;
  const code = league?.id ?? leagueId;
  const poolVisible = tab === "market" || tab === "draft";
  const pool = useMemo(() => {
    const players = new Map<string, PoolPlayer>();
    for (let pageIndex = poolPages.length - 1; pageIndex >= 0; pageIndex--) {
      for (const player of poolPages[pageIndex]) players.set(player.id, player);
    }
    return [...players.values()].sort((a, b) => a.adp - b.adp);
  }, [poolPages]);

  useEffect(() => {
    if (!db || !user || !leagueId) {
      setLeague(null);
      setMember(null);
      return;
    }
    let active = true;
    const root = doc(db, "leagues", leagueCode(leagueId));
    const memberRef = doc(db, "leagues", leagueCode(leagueId), "members", email);
    Promise.all([
      getDoc(root),
      getDoc(memberRef),
    ]).then(async ([leagueSnap, memberSnap]) => {
      if (!active) return;
      if (!leagueSnap.exists()) {
        setError("League code not found.");
        return;
      }
      if (!memberSnap.exists()) {
        setError("Your email has not been added to this league yet. Ask the commissioner to invite you.");
        return;
      }
      const leagueData = leagueSnap.data();
      const memberData = memberSnap.data() as Member;
      if (leagueData.commissionerUid === user.uid && memberData.role !== "commissioner") {
        await updateDoc(memberRef, { role: "commissioner" });
        memberData.role = "commissioner";
      }
      setLeague({ id: leagueSnap.id, ...leagueData } as League);
      setMember(memberData);
      setError("");
    }).catch((cause: unknown) => active && setError(errorText(cause)));
    return () => { active = false; };
  }, [user, leagueId, email]);

  useEffect(() => {
    const database = db;
    if (!database || !league || !member) return;
    const root = `leagues/${league.id}`;
    const stops = [
      onSnapshot(doc(database, root), (snapshot) => snapshot.exists() && setLeague({ id: snapshot.id, ...snapshot.data() } as League), (cause) => setError(errorText(cause))),
      onSnapshot(collection(database, root, "teams"), (snapshot) => setTeams(snapshot.docs.map((item) => ({ id: item.id, ...item.data() } as Team))), (cause) => setError(errorText(cause))),
      onSnapshot(doc(database, root, "draft", "current"), (snapshot) => setDraft(snapshot.exists() ? snapshot.data() as DraftState : emptyDraft), (cause) => setError(errorText(cause))),
      onSnapshot(collection(database, root, "trades"), (snapshot) => setTrades(snapshot.docs.map((item) => ({ id: item.id, ...item.data() } as Trade))), (cause) => setError(errorText(cause))),
      onSnapshot(doc(database, root, "watchlists", email), (snapshot) => {
        setWatchlist(snapshot.exists() ? snapshot.data().players ?? {} : {});
        setTradeTargets(snapshot.exists() ? snapshot.data().tradeTargets ?? {} : {});
      }, (cause) => setError(errorText(cause))),
    ];
    return () => stops.forEach((stop) => stop());
  }, [league?.id, member, email]);

  useEffect(() => {
    const database = db;
    if (!database || !league || !member || !poolVisible) {
      setPoolPages([]);
      setPoolHasMore(false);
      setPoolLoading(false);
      setPoolLoadingMore(false);
      poolLoadingMoreRef.current = false;
      return;
    }

    const poolRef = collection(database, "leagues", league.id, "pool");
    poolPageCursors.current = [];
    poolPageUnsubscribes.current = [];
    poolFirstPageLoaded.current = false;
    poolLoadingMoreRef.current = false;
    setPoolPages([]);
    setPoolHasMore(false);
    setPoolLoading(true);
    setPoolLoadingMore(false);

    const firstPage = firestoreQuery(poolRef, orderBy("adp"), limit(poolPageSize));
    poolPageUnsubscribes.current[0] = onSnapshot(firstPage, (snapshot) => {
      const players = snapshot.docs.map((item) => ({ id: item.id, ...item.data() } as PoolPlayer));
      setPoolPages((current) => [players, ...current.slice(1)]);
      setPoolLoading(false);
      if (!poolFirstPageLoaded.current) {
        poolPageCursors.current[0] = snapshot.docs.at(-1) ?? null;
        poolFirstPageLoaded.current = true;
        setPoolHasMore(snapshot.size === poolPageSize);
      }
    }, (cause) => {
      setPoolLoading(false);
      setError(errorText(cause));
    });

    return () => {
      poolPageUnsubscribes.current.forEach((stop) => stop());
      poolPageUnsubscribes.current = [];
      poolPageCursors.current = [];
      poolFirstPageLoaded.current = false;
      poolLoadingMoreRef.current = false;
    };
  }, [league?.id, member, poolVisible]);

  const loadMorePool = async () => {
    const database = db;
    if (!database || !league || poolLoadingMoreRef.current) return;
    const pageIndex = poolPageCursors.current.length;
    const cursor = poolPageCursors.current[pageIndex - 1];
    if (!cursor) return;

    poolLoadingMoreRef.current = true;
    setPoolLoadingMore(true);
    const nextPage = firestoreQuery(
      collection(database, "leagues", league.id, "pool"),
      orderBy("adp"),
      startAfter(cursor),
      limit(poolPageSize),
    );
    let pageInitialized = false;
    poolPageUnsubscribes.current[pageIndex] = onSnapshot(nextPage, (snapshot) => {
      const players = snapshot.docs.map((item) => ({ id: item.id, ...item.data() } as PoolPlayer));
      setPoolPages((current) => {
        const pages = [...current];
        pages[pageIndex] = players;
        return pages;
      });
      if (!pageInitialized) {
        pageInitialized = true;
        if (snapshot.size) poolPageCursors.current[pageIndex] = snapshot.docs.at(-1) ?? null;
        setPoolHasMore(snapshot.size === poolPageSize);
        setPoolLoadingMore(false);
        poolLoadingMoreRef.current = false;
      }
    }, (cause) => {
      setPoolLoadingMore(false);
      poolLoadingMoreRef.current = false;
      setError(errorText(cause));
    });
  };

  const run = async (action: () => Promise<void>, success?: string) => {
    setError("");
    setNotice("");
    try {
      await action();
      if (success) setNotice(success);
    } catch (cause) {
      setError(errorText(cause));
    }
  };

  const connectLeague = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const id = leagueCode(String(form.get("leagueId") ?? ""));
    if (!id || !user || !db) return;
    const database = db;
    setLoading(true);
    await run(async () => {
      const snap = await getDoc(doc(database, "leagues", id));
      const memberRef = doc(database, "leagues", id, "members", email);
      if (!snap.exists()) {
        const name = String(form.get("leagueName") || "Dynasty League");
        await setDoc(doc(database, "leagues", id), {
          name, commissionerUid: user.uid, season: new Date().getFullYear(),
          seasonStarted: false, salaryCap: 1000, rosterLimit: 25, irLimit: 3, taxiLimit: 3,
          bidIncrement: 1, matchMinutes: 5, sleeperLeagueId: "", contractLockAt: "",
          freeAgentDraftAt: "", rookieDraftAt: "",
        });
        await setDoc(memberRef, { email, role: "commissioner" });
        setNotice("League created. Add your teams and invite managers in Commissioner settings.");
      } else {
        const membership = await getDoc(memberRef);
        if (!membership.exists()) throw new Error("You are not a member of this league. Ask its commissioner to invite your email.");
        setMember(membership.data() as Member);
      }
      localStorage.setItem("dynasty-league", id);
      setLeagueId(id);
      setError("");
    });
    setLoading(false);
  };

  if (!firebaseConfigured || !auth || !db) return <FirebaseSetup />;
  if (!user) return <AuthScreen />;
  if (!league || !member) return (
    <div className="connect-page">
      <header className="brand"><div className="brand-mark"><Shield size={22} /></div><div><b>DYNASTY</b><span>LEAGUE MANAGER</span></div></header>
      <form className="connect-card" onSubmit={connectLeague}>
        <p className="eyebrow">WELCOME, {user.displayName || email}</p>
        <h1>Connect to your league</h1>
        <p>Enter a league code to join, or create a league with a new code. New leagues are created with you as commissioner.</p>
        <label>League code<input name="leagueId" placeholder="e.g. NORTHSTAR-26" defaultValue={leagueId} required /></label>
        <label className="optional">New league name<input name="leagueName" placeholder="Dynasty League" /></label>
        {error && <p className="error">{error}</p>}
        <button className="primary full" disabled={loading}>{loading ? "Connecting…" : "Continue"} <ChevronDown size={16} /></button>
        <button type="button" className="text-button" onClick={() => auth && void signOut(auth)}><LogOut size={15} /> Sign out</button>
      </form>
    </div>
  );

  const nav: { id: Tab; label: string; icon: typeof Activity }[] = [
    { id: "overview", label: "League", icon: Activity },
    { id: "team", label: "My team", icon: Shield },
    { id: "contracts", label: "Contracts", icon: ClipboardList },
    { id: "draft", label: "Draft room", icon: Award },
    { id: "market", label: "Player pool", icon: Search },
    { id: "trades", label: "Trades", icon: ArrowLeftRight },
    ...(commissioner ? [{ id: "commissioner" as const, label: "Commissioner", icon: Settings }] : []),
  ];

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <header className="brand"><div className="brand-mark"><Shield size={22} /></div><div><b>DYNASTY</b><span>LEAGUE MANAGER</span></div></header>
        <div className="league-switch"><span>YOUR LEAGUE</span><strong>{league.name}</strong><small>Season {league.season} · {code}</small></div>
        <nav>{nav.map(({ id, label, icon: Icon }) => <button key={id} className={tab === id ? "nav-item selected" : "nav-item"} onClick={() => setTab(id)}><Icon size={18} />{label}{id === "trades" && trades.some((trade) => trade.status === "pending" && trade.targetEmail === email) && <i />}</button>)}</nav>
        <div className="sidebar-bottom">
          <div className="user-chip"><div className="avatar">{(myTeam?.name ?? email).slice(0, 1).toUpperCase()}</div><div><b>{myTeam?.name ?? (commissioner ? "Commissioner" : "League member")}</b><span>{email}</span></div></div>
          <button className="nav-item signout" onClick={() => auth && void signOut(auth)}><LogOut size={17} />Sign out</button>
        </div>
      </aside>
      <main className="main-content">
        <header className="topbar"><div><p className="eyebrow">SEASON {league.season}</p><h1>{nav.find((item) => item.id === tab)?.label}</h1></div><div className="topbar-right"><span className="live-status"><i /> Live league data</span>{commissioner && <span className="role-pill"><Crown size={13} /> Commissioner</span>}{isCommissioner && <button type="button" className="quiet-button commissioner-mode-toggle" aria-label={commissionerMode ? "Exit commissioner mode" : "Enter commissioner mode"} aria-pressed={commissionerMode} onClick={() => { const nextMode = !commissionerMode; setCommissionerMode(nextMode); if (!nextMode && tab === "commissioner") setTab("overview"); }}>{commissionerMode ? <Shield size={14} /> : <Crown size={14} />}{commissionerMode ? "Exit commissioner mode" : "Enter commissioner mode"}</button>}</div></header>
        {(error || notice) && <div className={error ? "banner error-banner" : "banner success-banner"}>{error || notice}<button onClick={() => { setError(""); setNotice(""); }}><X size={15} /></button></div>}
        {tab === "overview" && <Overview league={league} teams={teams} myTeam={myTeam} draft={draft} setTab={setTab} />}
        {tab === "team" && <TeamView league={league} teams={teams} team={myTeam} ownerTeam={myTeam} commissioner={commissioner} run={run} />}
        {tab === "contracts" && <ContractsView league={league} teams={teams} email={email} targets={tradeTargets} run={run} />}
        <DraftRoom league={league} teams={teams} pool={pool} draft={draft} myTeam={myTeam} email={email} commissioner={commissioner} canManageAllTeams={isCommissioner} visible={tab === "draft"} poolHasMore={poolHasMore} poolLoading={poolLoading} poolLoadingMore={poolLoadingMore} loadMorePool={loadMorePool} run={run} />
        {tab === "market" && <Market league={league} pool={pool} team={myTeam} email={email} watchlist={watchlist} poolHasMore={poolHasMore} poolLoading={poolLoading} poolLoadingMore={poolLoadingMore} loadMorePool={loadMorePool} setError={setError} run={run} />}
        {tab === "trades" && <TradesView league={league} teams={teams} trades={trades} myTeam={myTeam} email={email} commissioner={commissioner} run={run} />}
        {isCommissioner && <Commissioner league={league} teams={teams} user={user} isCommissioner={isCommissioner} visible={commissioner && tab === "commissioner"} run={run} setNotice={setNotice} setError={setError} />}
        <footer className="footnote"><span>Dynasty League Manager</span><span>Changes sync live across your league</span></footer>
      </main>
    </div>
  );
}

function FirebaseSetup() {
  return <div className="setup-page"><div className="setup-card"><div className="brand-mark"><Shield size={24} /></div><p className="eyebrow">FIRST-TIME SETUP</p><h1>Connect your Firebase project</h1><p>This app uses Firebase Authentication and Cloud Firestore for live league data. Add your Firebase web app settings as Netlify environment variables, or copy <code>.env.example</code> to <code>.env.local</code> for local development.</p><ol><li>Create a Firebase project and register a web app.</li><li>Enable Email/Password sign-in and create a Cloud Firestore database.</li><li>Set the six <code>VITE_FIREBASE_*</code> values in Netlify.</li><li>Publish <code>firestore.rules</code> to your Firestore database.</li></ol><p className="muted">No app data is stored until you connect Firebase.</p></div></div>;
}

function AuthScreen() {
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const currentAuth = auth;
    if (!currentAuth) return;
    const data = new FormData(event.currentTarget);
    setBusy(true); setError("");
    try {
      const email = String(data.get("email"));
      const password = String(data.get("password"));
      if (creating) await createUserWithEmailAndPassword(currentAuth, email, password);
      else await signInWithEmailAndPassword(currentAuth, email, password);
    } catch (cause) { setError(errorText(cause)); }
    finally { setBusy(false); }
  };
  return <div className="auth-page"><div className="auth-art"><div className="art-glow" /><div className="brand"><div className="brand-mark"><Shield size={22} /></div><div><b>DYNASTY</b><span>LEAGUE MANAGER</span></div></div><div className="art-copy"><p className="eyebrow">BUILD YOUR DYNASTY</p><h1>Every contract.<br /><em>Every season.</em></h1><p>One live home for your league’s rosters, cap, drafts, and deals.</p></div><div className="art-quote">“The edge is in the details.”</div></div><form className="auth-form" onSubmit={submit}><p className="eyebrow">LEAGUE ACCESS</p><h2>{creating ? "Create your account" : "Welcome back"}</h2><p className="muted">{creating ? "Use the email your commissioner will invite." : "Sign in to manage your team."}</p><label>Email address<input name="email" type="email" autoComplete="email" required placeholder="you@example.com" /></label><label>Password<input name="password" type="password" minLength={6} autoComplete={creating ? "new-password" : "current-password"} required placeholder="At least 6 characters" /></label>{error && <p className="error">{error}</p>}<button className="primary full" disabled={busy}>{busy ? "Please wait…" : creating ? "Create account" : "Sign in"}</button><p className="switch-auth">{creating ? "Already registered?" : "New to the league?"} <button type="button" onClick={() => { setCreating(!creating); setError(""); }}>{creating ? "Sign in" : "Create account"}</button></p></form></div>;
}

function Overview({ league, teams, myTeam, draft, setTab }: { league: League; teams: Team[]; myTeam: Team | null; draft: DraftState; setTab: (tab: Tab) => void }) {
  const [capSeasonOffset, setCapSeasonOffset] = useState(0);
  const cap = myTeam ? capUsed(myTeam, league.season) : 0;
  const active = myTeam ? activeRosterCount(myTeam) : 0;
  const selectedCapSeason = league.season + capSeasonOffset;
  const leaders = capLeaderboard(teams, selectedCapSeason, league.salaryCap);
  return <div className="view-stack">
    <section className="welcome-panel"><div><span className="welcome-kicker">LEAGUE SNAPSHOT</span><h2>{myTeam ? `Welcome back, ${myTeam.name}.` : "Your league is ready."}</h2><p>Manage contracts, make your cap count, and get ready for draft day.</p><button className="button-light" onClick={() => setTab("team")}>View my roster <ChevronDown size={15} /></button></div><div className="welcome-ball"><span>DYNASTY</span><Shield size={86} strokeWidth={1} /></div></section>
    <div className="metric-grid"><Metric label="My cap space" value={money(league.salaryCap - cap)} detail={`${money(cap)} committed of ${money(league.salaryCap)}`} icon={<CircleDollarSign />} accent="green" /><Metric label="Roster spots" value={`${active} / ${league.rosterLimit}`} detail={`${league.rosterLimit - active} active roster spots open`} icon={<Users />} accent="blue" /><Metric label="Teams" value={`${teams.length}`} detail="League managers" icon={<Shield />} accent="gold" /><Metric label="Draft room" value={draft.auction ? "LIVE" : draft.rookieOpen || draft.freeAgentOpen ? "OPEN" : "CLOSED"} detail={draft.auction ? `${draft.auction.player.name} is on the block` : "Rookie + free agent drafts"} icon={<Award />} accent="purple" /></div>
    <div className="content-grid"><section className="panel"><div className="panel-heading"><div><p className="eyebrow">LEAGUE FINANCES</p><h3>Cap space leaderboard</h3></div><div className="cap-leader-actions"><select aria-label="Cap leaderboard season" value={capSeasonOffset} onChange={(event) => setCapSeasonOffset(Number(event.target.value))}>{Array.from({ length: 5 }, (_, offset) => <option key={offset} value={offset}>{league.season + offset}{offset === 0 ? " · current" : ""}</option>)}</select><button className="quiet-button" onClick={() => setTab("team")}>My roster <ChevronDown size={14} /></button></div></div>{leaders.length ? <div className="leader-list">{leaders.map(({ team, used, space }, index) => <div className="leader-row" key={team.id}><span className="leader-rank">{String(index + 1).padStart(2, "0")}</span><div className="leader-team"><b>{team.name}</b><span>{activeRosterCount(team)} / {league.rosterLimit} active · {team.players.filter((p) => p.status === "IR").length} IR · {team.players.filter((p) => p.status === "Taxi").length} Taxi</span></div><div className="leader-bar"><i style={{ width: `${league.salaryCap > 0 ? Math.max(0, Math.min(100, used / league.salaryCap * 100)) : 0}%` }} /></div><strong className={space < 0 ? "cap-space-negative" : undefined}>{money(space)}<small> available</small></strong></div>)}</div> : <EmptyState title="No teams have been added" text="The commissioner can add teams and managers in settings." />}{capSeasonOffset > 0 && <p className="table-note">Projected using current contracts, dead money, and the current salary cap; roster counts are current.</p>}</section><section className="panel season-panel"><div className="panel-heading"><div><p className="eyebrow">SEASON TIMELINE</p><h3>League calendar</h3></div><CalendarDays size={20} className="muted-icon" /></div><ScheduleItem title="Contract lock" date={league.contractLockAt} /><ScheduleItem title="Rookie draft" date={league.rookieDraftAt} /><ScheduleItem title="Free agent draft" date={league.freeAgentDraftAt} /><button className="quiet-button" onClick={() => setTab("draft")}>Go to draft room <ChevronDown size={14} /></button></section></div>
    <section className="panel"><div className="panel-heading"><div><p className="eyebrow">SLEEPER ROSTER DATA</p><h3>Season record and points</h3></div></div><div className="table-wrap"><table><thead><tr><th>Team</th><th>Record</th><th>PF</th><th>PA</th><th>Max PF</th></tr></thead><tbody>{teams.map((team) => <tr key={team.id}><td>{team.name}</td><td>{team.sleeperWins === undefined ? "—" : `${team.sleeperWins}-${team.sleeperLosses ?? 0}-${team.sleeperTies ?? 0}`}</td><td>{formatPoints(team.sleeperPointsFor)}</td><td>{formatPoints(team.sleeperPointsAgainst)}</td><td>{team.maxPF > 0 ? formatPoints(team.maxPF) : "—"}</td></tr>)}{!teams.length && <tr><td colSpan={5}>No league teams have been configured.</td></tr>}</tbody></table></div><p className="table-note">Record, points, and Max PF are imported from Sleeper’s current-season roster data.</p></section>
  </div>;
}

function Metric({ label, value, detail, icon, accent }: { label: string; value: string; detail: string; icon: React.ReactNode; accent: string }) {
  return <div className="metric-card"><div className={`metric-icon ${accent}`}>{icon}</div><span>{label}</span><strong>{value}</strong><small>{detail}</small></div>;
}

function ScheduleItem({ title, date }: { title: string; date: string }) {
  return <div className="schedule-item"><i /><div><b>{title}</b><span>{date ? new Date(date).toLocaleString() : "Not scheduled"}</span></div></div>;
}

function TeamView({ league, teams, team: initialTeam, ownerTeam, commissioner, allowTeamSelection = true, run }: { league: League; teams: Team[]; team: Team | null; ownerTeam: Team | null; commissioner: boolean; allowTeamSelection?: boolean; run: (action: () => Promise<void>, success?: string) => Promise<void> }) {
  const [editing, setEditing] = useState<string | null>(null);
  const [selectedTeamId, setSelectedTeamId] = useState(initialTeam?.id ?? "");
  useEffect(() => {
    setSelectedTeamId(initialTeam?.id ?? "");
    setEditing(null);
  }, [initialTeam?.id]);
  const team = teams.find((item) => item.id === selectedTeamId) ?? initialTeam ?? teams[0] ?? null;
  const canEditTeam = !!team && (team.id === ownerTeam?.id || commissioner);
  if (!team) return <EmptyState title="No team is linked to your account" text="Ask the commissioner to add your email address to a team." />;
  const saveTeam = (next: Team) => run(async () => {
    if (!canEditTeam) throw new Error("You can only change your own roster.");
    if (!db) return;
    const database = db;
    const teamRef = doc(database, "leagues", league.id, "teams", team.id);
    await runTransaction(database, async (transaction) => {
      const snapshot = await transaction.get(teamRef);
      if (!snapshot.exists()) throw new Error("Team data could not be found.");
      const currentTeam = snapshot.data() as Team;
      const { franchiseTagsBySeason: nextTagHistory, ...teamData } = next;
      const tagHistory = currentTeam.franchiseTagsBySeason ?? nextTagHistory;
      transaction.set(teamRef, {
        ...teamData,
        ...(tagHistory ? { franchiseTagsBySeason: tagHistory } : {}),
      }, { merge: true });
    });
  }, "Team updated.");
  const saveContract = (player: Player, salary: number, years: number) => {
    if (!canEditTeam) return;
    if (league.seasonStarted && !commissioner) return;
    if (!Number.isFinite(salary) || salary < 0 || !Number.isInteger(years) || years < 1 || years > 5) return;
    if (capUsed(team, league.season) - player.salary + salary > league.salaryCap) {
      void run(async () => { throw new Error("This contract would put your team over the salary cap."); });
      setEditing(null);
      return;
    }
    const players = team.players.map((item) => item.id === player.id ? { ...item, salary, yearsRemaining: years, contractEndSeason: league.season + years - 1 } : item);
    void saveTeam({ ...team, players });
    setEditing(null);
  };
  const cut = (player: Player) => {
    if (!canEditTeam) return;
    const players = team.players.filter((item) => item.id !== player.id);
    const deadContracts = player.contractEndSeason >= league.season ? [...team.deadContracts, { playerId: player.id, playerName: player.name, position: player.position, nflTeam: player.nflTeam, salary: player.salary, endSeason: player.contractEndSeason, yearsRemaining: player.yearsRemaining, acquisition: player.acquisition, rookie: player.rookie, tagEligible: player.tagEligible, tagged: player.tagged, waiverTagged: player.waiverTagged }] : team.deadContracts;
    void saveTeam({ ...team, players, deadContracts });
  };
  const revive = (contractIndex: number) => {
    if (!canEditTeam) return;
    const dead = team.deadContracts[contractIndex];
    if (!dead) return;
    const players = [...team.players, { id: dead.playerId, name: dead.playerName, position: dead.position, nflTeam: dead.nflTeam, salary: dead.salary, yearsRemaining: dead.yearsRemaining, contractEndSeason: dead.endSeason, status: "active" as const, acquisition: dead.acquisition, rookie: dead.rookie, tagEligible: dead.tagEligible, tagged: dead.tagged, waiverTagged: dead.waiverTagged }];
    void saveTeam({ ...team, players, deadContracts: team.deadContracts.filter((_, index) => index !== contractIndex) });
  };
  const updateStatus = (player: Player, status: PlayerStatus) => {
    if (!canEditTeam) return;
    const inSlot = team.players.filter((item) => item.status === status && item.id !== player.id).length;
    if (status === "active" && activeRosterCount(team) >= league.rosterLimit && player.status !== "active") return;
    if ((status === "IR" && inSlot >= league.irLimit) || (status === "Taxi" && inSlot >= league.taxiLimit)) return;
    if (status === "Taxi" && !player.rookie) return;
    void saveTeam({ ...team, players: team.players.map((item) => item.id === player.id ? { ...item, status } : item) });
  };
  const setTradeBlock = (player: Player) => {
    if (!canEditTeam) return;
    const onTradeBlock = !player.onTradeBlock;
    void run(async () => {
      if (!db) throw new Error("The database is not available.");
      const database = db;
      const teamRef = doc(database, "leagues", league.id, "teams", team.id);
      await runTransaction(database, async (transaction) => {
        const snapshot = await transaction.get(teamRef);
        if (!snapshot.exists()) throw new Error("Team data could not be found.");
        const currentTeam = snapshot.data() as Team;
        if (!currentTeam.players.some((item) => item.id === player.id)) {
          throw new Error("This player is no longer on the roster.");
        }
        transaction.update(teamRef, {
          players: currentTeam.players.map((item) =>
            item.id === player.id ? { ...item, onTradeBlock } : item,
          ),
        });
      });
    }, onTradeBlock ? "Player added to the trade block." : "Player removed from the trade block.");
  };
  const tag = (player: Player) => {
    if (!canEditTeam) return;
    void run(async () => {
      if (!db) throw new Error("The database is not available.");
      const database = db;
      const teamRef = doc(database, "leagues", league.id, "teams", team.id);
      const leagueRef = doc(database, "leagues", league.id);
      await runTransaction(database, async (transaction) => {
        const [teamSnapshot, leagueSnapshot] = await Promise.all([
          transaction.get(teamRef),
          transaction.get(leagueRef),
        ]);
        if (!teamSnapshot.exists() || !leagueSnapshot.exists()) throw new Error("Team or league data could not be found.");
        const currentTeam = { id: teamSnapshot.id, ...teamSnapshot.data() } as Team;
        const currentLeague = leagueSnapshot.data() as League;
        const currentPlayer = currentTeam.players.find((item) => item.id === player.id);
        if (!currentPlayer) throw new Error("This player is no longer on your roster.");
        if (currentLeague.seasonStarted) throw new Error("Franchise tags are locked once the season starts.");

        const isTaggedThisSeason = currentPlayer.tagged &&
          (currentPlayer.taggedSeason ?? currentLeague.season) === currentLeague.season;
        const seasonKey = String(currentLeague.season);
        const currentlyTaggedIds = [...new Set([
          ...(currentTeam.franchiseTagsBySeason?.[seasonKey] ?? []),
          ...currentTeam.players
            .filter((item) => item.tagged && (item.taggedSeason ?? currentLeague.season) === currentLeague.season)
            .map((item) => item.id),
        ])];
        const nextTaggedIds = isTaggedThisSeason
          ? currentlyTaggedIds.filter((id) => id !== currentPlayer.id)
          : [...new Set([...currentlyTaggedIds, currentPlayer.id])];
        if (!isTaggedThisSeason) {
          throw new Error("Franchise tags can only be assigned to eligible players after their contracts expire.");
        }

        transaction.update(teamRef, {
          players: currentTeam.players.map((item) => item.id === player.id
            ? isTaggedThisSeason
              ? { ...item, tagged: false }
              : { ...item, tagged: true, taggedSeason: currentLeague.season }
            : item),
          franchiseTagsBySeason: {
            ...currentTeam.franchiseTagsBySeason,
            [seasonKey]: nextTaggedIds,
          },
        });
      });
    }, player.tagged ? "Franchise tag removed." : "Franchise tag applied.");
  };
  const players = team.players
    .filter((player) => player.status !== "cut")
    .sort((a, b) =>
      rosterPositionOrder.indexOf(a.position) - rosterPositionOrder.indexOf(b.position) ||
      b.salary - a.salary ||
      b.yearsRemaining - a.yearsRemaining ||
      a.name.localeCompare(b.name),
    );
  const counts = { active: players.filter((p) => p.status === "active").length, IR: players.filter((p) => p.status === "IR").length, Taxi: players.filter((p) => p.status === "Taxi").length };
  const tagIdsForSeason = new Set([
    ...(team.franchiseTagsBySeason?.[String(league.season)] ?? []),
    ...players
      .filter((player) => player.tagged && (player.taggedSeason ?? league.season) === league.season)
      .map((player) => player.id),
  ]);
  const taggedCount = tagIdsForSeason.size;
  const capOutlook = Array.from({ length: 5 }, (_, offset) => {
    const season = league.season + offset;
    const committed = capUsed(team, season);
    return { season, committed, space: league.salaryCap - committed };
  });
  const futurePickSeasons = [league.season + 1, league.season + 2];
  const projectedPickPlacement = new Map(
    fallbackRookieDraftOrder(teams).map((originalTeam, index) => [originalTeam.id, index + 1] as const),
  );
  const futurePicks = team.picks
    .filter((pick) => pick.ownerTeamId === team.id && futurePickSeasons.includes(pick.season))
    .sort((a, b) => a.season - b.season || a.round - b.round || a.originalTeamId.localeCompare(b.originalTeamId));
  return <div className="view-stack"><div className="team-summary"><div className="team-summary-main"><p className="eyebrow">TEAM OVERVIEW{!canEditTeam ? " · VIEW ONLY" : ""}</p><h2>{team.name}</h2><p>{team.ownerEmail}</p>{allowTeamSelection && <label className="team-view-picker"><span>View roster</span><select value={team.id} onChange={(event) => { setSelectedTeamId(event.target.value); setEditing(null); }} aria-label="View a league team roster">{teams.map((item) => <option key={item.id} value={item.id}>{item.name} — {item.ownerEmail}</option>)}</select></label>}</div><div className="team-stats"><span>Cap space<strong>{money(league.salaryCap - capUsed(team, league.season))}</strong></span><span>Active roster<strong>{counts.active} / {league.rosterLimit}</strong></span><span>IR / Taxi<strong>{counts.IR}/{league.irLimit} · {counts.Taxi}/{league.taxiLimit}</strong></span><span>Tags used<strong>{taggedCount} / 3</strong></span></div></div>
    <section className="panel"><div className="panel-heading"><div><p className="eyebrow">CONTRACT PROJECTION</p><h3>Future cap outlook</h3></div></div><div className="table-wrap"><table><thead><tr><th>Season</th><th>Projected cap hit</th><th>Cap space</th><th>Cap used</th></tr></thead><tbody>{capOutlook.map(({ season, committed, space }) => <tr key={season}><td>{season}{season === league.season ? " · current" : ""}</td><td>{money(committed)}</td><td className={space < 0 ? "cap-space-negative" : "cap-space-positive"}>{money(space)}</td><td><div className="cap-meter"><i style={{ width: `${league.salaryCap > 0 ? Math.max(0, Math.min(100, committed / league.salaryCap * 100)) : 0}%` }} /></div></td></tr>)}</tbody></table></div><p className="table-note">Projection includes existing player contracts and dead money through their end seasons. It assumes no new signings, cuts, or trades.</p></section>
    <div className="roster-layout">
    {(["active", "Taxi", "IR"] as const).map((slot) => {
      const slotPlayers = players.filter((player) => player.status === slot);
      const title = slot === "active" ? "Active roster" : slot === "Taxi" ? "Taxi squad" : "Injured reserve";
      const limit = slot === "active" ? league.rosterLimit : slot === "Taxi" ? league.taxiLimit : league.irLimit;
      return <section className={`panel roster-section roster-${slot.toLowerCase()}`} key={slot}><div className="panel-heading"><div><p className="eyebrow">CONTRACTS & ROSTER</p><h3>{title}</h3></div><span className="count-pill">{slotPlayers.length} / {limit}</span></div><div className="table-wrap"><table><thead><tr><th>Player</th><th>NFL team</th><th>Slot</th><th>Acquired</th><th>Salary</th><th>Years left</th><th>Contract through</th><th>Actions</th></tr></thead><tbody>
      {slotPlayers.map((player) => {
        const isTaggedThisSeason = player.tagged && (player.taggedSeason ?? league.season) === league.season;
        const tagDisabled = !isTaggedThisSeason || league.seasonStarted;
        const tagTitle = isTaggedThisSeason
          ? "Remove franchise tag"
          : "Franchise tags are available after a player's contract expires";
        return <tr key={player.id}><td><div className="player-cell"><span className={`position-chip ${player.position}`}>{player.position}</span><b>{player.name}</b>{player.rookie && <span className="rookie-pill"><Star size={10} /> ROOKIE</span>}{isTaggedThisSeason && <span className="tag-pill">TAGGED</span>}{player.waiverTagged && <span className="waiver-tag-pill">WAIVER TAG</span>}{player.onTradeBlock && <span className="trade-block-pill">TRADE BLOCK</span>}</div></td><td>{player.nflTeam || "—"}</td><td><select value={player.status} disabled={!canEditTeam} onChange={(e) => updateStatus(player, e.target.value as PlayerStatus)}><option value="active">Active</option><option value="IR">IR</option><option value="Taxi" disabled={!player.rookie}>Taxi</option></select></td><td><span className={`acquisition ${player.acquisition}`}>{player.acquisition}</span></td><td>{editing === player.id ? <input className="inline-input" type="number" min="0" max={league.salaryCap} defaultValue={player.salary} id={`salary-${player.id}`} /> : money(player.salary)}</td><td>{editing === player.id ? <select className="inline-select" id={`years-${player.id}`} defaultValue={player.yearsRemaining}>{[1, 2, 3, 4, 5].map((year) => <option value={year} key={year}>{year}</option>)}</select> : player.yearsRemaining}</td><td>’{String(player.contractEndSeason).slice(-2)}</td><td><div className="row-actions">{editing === player.id ? <><button title="Save contract" onClick={() => saveContract(player, Number((document.getElementById(`salary-${player.id}`) as HTMLInputElement | null)?.value), Number((document.getElementById(`years-${player.id}`) as HTMLSelectElement | null)?.value))}><Check size={15} /></button><button title="Cancel" onClick={() => setEditing(null)}><X size={15} /></button></> : <><button title="Edit contract" disabled={!canEditTeam || (league.seasonStarted && !commissioner)} onClick={() => setEditing(player.id)}><Settings size={14} /></button><button aria-label={isTaggedThisSeason ? "Remove franchise tag" : "Franchise tag"} disabled={!canEditTeam || tagDisabled} title={tagTitle} onClick={() => tag(player)}><Crown size={14} /></button><button className={player.onTradeBlock ? "trade-block-active" : ""} aria-label={player.onTradeBlock ? "Remove from trade block" : "Add to trade block"} aria-pressed={!!player.onTradeBlock} title={player.onTradeBlock ? "Remove from trade block" : "Add to trade block"} disabled={!canEditTeam} onClick={() => setTradeBlock(player)}><ArrowLeftRight size={14} /></button><button title="Cut player" disabled={!canEditTeam} onClick={() => cut(player)}><Trash2 size={14} /></button></>}</div></td></tr>;
      })}
      {!slotPlayers.length && <tr><td colSpan={8}><EmptyState title={`No players in ${title.toLowerCase()}`} text="Players assigned to this slot appear here." /></td></tr>}
    </tbody></table></div></section>;
    })}
    <section className="panel roster-dead"><div className="panel-heading"><div><p className="eyebrow">DEAD MONEY</p><h3>Dead cap contracts</h3></div><span className="count-pill">{money(team.deadContracts.filter((item) => item.endSeason >= league.season).reduce((sum, item) => sum + item.salary, 0))}</span></div>{team.deadContracts.length ? <div className="dead-list">{team.deadContracts.map((contract, index) => <div className="dead-row" key={`${contract.playerId}-${index}`}><span><b>{contract.playerName}</b><small> through {contract.endSeason}</small></span><strong>{money(contract.salary)} / year</strong>{commissioner && canEditTeam && <button className="quiet-button" onClick={() => revive(index)}>Undo cut</button>}</div>)}</div> : <EmptyState title="No dead cap contracts" text="Cut-player cap obligations appear here." />}</section>
    </div>
    <section className="panel">
      <div className="panel-heading"><div><p className="eyebrow">ROOKIE DRAFT</p><h3>Upcoming draft picks</h3></div><span className="count-pill">{futurePicks.length} picks</span></div>
      <p className="panel-description">{futurePickSeasons[0]} projected placement uses the current Max PF/playoff order and can change. {futurePickSeasons[1]} placement is not projected yet.</p>
      {futurePickSeasons.map((season) => {
        const seasonPicks = futurePicks.filter((pick) => pick.season === season);
        return <div key={season}>
          <h4>{season} rookie picks</h4>
          {seasonPicks.length ? <div className="dead-list">{seasonPicks.map((pick) => {
            const originalTeamName = teams.find((item) => item.id === pick.originalTeamId)?.name ?? "Unknown team";
            const placement = season === futurePickSeasons[0]
              ? projectedPickPlacement.get(pick.originalTeamId)
              : undefined;
            const pickNumber = placement === undefined ? undefined : (pick.round - 1) * teams.length + placement;
            return <div className="dead-row" key={`${pick.season}:${pick.round}:${pick.originalTeamId}`}>
              <span><b>{pick.season} · Round {pick.round}</b><small>{pick.originalTeamId === team.id ? "Own pick" : `Originally ${originalTeamName}`}</small></span>
              <strong>{pickNumber ? `Projected #${pickNumber}` : "Placement TBD"}</strong>
            </div>;
          })}</div> : <p className="table-note">No {season} picks synced yet.</p>}
        </div>;
      })}
    </section>
    {commissioner && canEditTeam && <AddPlayerForm team={team} league={league} run={run} />}
  </div>;
}

function AddPlayerForm({ team, league, run }: { team: Team; league: League; run: (action: () => Promise<void>, success?: string) => Promise<void> }) {
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const formElement = event.currentTarget;
    const data = new FormData(event.currentTarget);
    const player: Player = { id: `manual-${crypto.randomUUID()}`, name: String(data.get("name")), position: data.get("position") as Player["position"], nflTeam: String(data.get("nflTeam")), salary: Number(data.get("salary")), yearsRemaining: Number(data.get("years")), contractEndSeason: league.season + Number(data.get("years")) - 1, status: "active", acquisition: "auction", rookie: data.get("rookie") === "on" };
    void run(async () => {
      if (!db) return;
      await updateDoc(doc(db, "leagues", league.id, "teams", team.id), { players: [...team.players, player] });
      formElement.reset();
    }, "Player added.");
  };
  return <section className="panel"><div className="panel-heading"><div><p className="eyebrow">COMMISSIONER TOOLS</p><h3>Add player to this roster</h3></div></div><form className="inline-form" onSubmit={submit}><input name="name" placeholder="Player name" required /><select name="position">{positions.map((position) => <option key={position}>{position}</option>)}</select><input name="nflTeam" placeholder="NFL team" /><input name="salary" type="number" min="0" placeholder="Salary" required /><select name="years">{[1, 2, 3, 4, 5].map((year) => <option key={year} value={year}>{year} yr</option>)}</select><label className="check-label"><input name="rookie" type="checkbox" /> Rookie</label><button className="primary"><Plus size={15} /> Add player</button></form></section>;
}

function Market({ league, pool, team, email, watchlist, poolHasMore, poolLoading, poolLoadingMore, loadMorePool, setError, run }: { league: League; pool: PoolPlayer[]; team: Team | null; email: string; watchlist: Record<string, string>; poolHasMore: boolean; poolLoading: boolean; poolLoadingMore: boolean; loadMorePool: () => Promise<void>; setError: Dispatch<SetStateAction<string>>; run: (action: () => Promise<void>, success?: string) => Promise<void> }) {
  const [query, setQuery] = useState("");
  const [position, setPosition] = useState("All");
  const [filter, setFilter] = useState<"all" | "rookie" | "watchlist">("all");
  const [poolSort, setPoolSort] = useState<PoolSort>("adp");
  const [waiverBid, setWaiverBid] = useState(1);
  const [teamTagPlayers, setTeamTagPlayers] = useState<PoolPlayer[]>([]);
  useEffect(() => {
    if (!db || !team) {
      setTeamTagPlayers([]);
      return;
    }
    let eligiblePlayers: PoolPlayer[] = [];
    let matchingPlayers: PoolPlayer[] = [];
    const updatePlayers = () => {
      const players = new Map<string, PoolPlayer>();
      [...eligiblePlayers, ...matchingPlayers].forEach((player) => players.set(player.id, player));
      setTeamTagPlayers([...players.values()]);
    };
    const poolRef = collection(db, "leagues", league.id, "pool");
    const stopEligible = onSnapshot(
      firestoreQuery(poolRef, where("tagEligibleTeamId", "==", team.id)),
      (snapshot) => {
        eligiblePlayers = snapshot.docs.map((item) => ({ id: item.id, ...item.data() } as PoolPlayer));
        updatePlayers();
      },
      (cause) => setError(errorText(cause)),
    );
    const stopMatching = onSnapshot(
      firestoreQuery(poolRef, where("matchTeamId", "==", team.id)),
      (snapshot) => {
        matchingPlayers = snapshot.docs.map((item) => ({ id: item.id, ...item.data() } as PoolPlayer));
        updatePlayers();
      },
      (cause) => setError(errorText(cause)),
    );
    return () => {
      stopEligible();
      stopMatching();
    };
  }, [league.id, team?.id, setError]);
  const hasCurrentSeasonData = league.sleeperProjectionSeason === String(league.season) &&
    league.sleeperProjectionDataVersion === sleeperPoolDataVersion;
  const hasCurrentSeasonProjections = hasCurrentSeasonData && league.sleeperProjectionPointsAvailable === true;
  const marketPool = useMemo(() => {
    const players = new Map(pool.map((player) => [player.id, player]));
    teamTagPlayers.forEach((player) => players.set(player.id, player));
    return [...players.values()];
  }, [pool, teamTagPlayers]);
  const availablePlayers = useMemo(() => marketPool.filter((player) => marketPositions.includes(player.position)), [marketPool]);
  const filtered = useMemo(() => {
    const players = availablePlayers.filter((player) =>
      (position === "All" || player.position === position) &&
      (filter !== "rookie" || player.rookie) &&
      (filter !== "watchlist" || player.id in watchlist) &&
      `${player.name} ${player.nflTeam}`.toLowerCase().includes(query.toLowerCase()),
    );
    if (poolSort === "ppr") return hasCurrentSeasonProjections
      ? sortByProjection(players)
      : players.sort((a, b) => a.name.localeCompare(b.name));
    return players.sort((a, b) =>
      (hasCurrentSeasonData ? playerAdp(a) : a.searchRank ?? a.adp) -
        (hasCurrentSeasonData ? playerAdp(b) : b.searchRank ?? b.adp) ||
      a.name.localeCompare(b.name),
    );
  }, [availablePlayers, position, filter, watchlist, query, poolSort, hasCurrentSeasonData, hasCurrentSeasonProjections]);
  const toggleWatch = (player: PoolPlayer) => void run(async () => {
    if (!db) return;
    const players = { ...watchlist };
    if (player.id in players) delete players[player.id];
    else players[player.id] = "";
    await setDoc(doc(db, "leagues", league.id, "watchlists", email), { players }, { mergeFields: ["players"] });
  }, "Watchlist updated.");
  const setNote = (player: PoolPlayer, note: string) => void run(async () => {
    if (!db) return;
    await setDoc(doc(db, "leagues", league.id, "watchlists", email), { players: { ...watchlist, [player.id]: note } }, { mergeFields: ["players"] });
  }, "Maximum offer note saved.");
  const toggleFranchiseTag = (player: PoolPlayer) => void run(async () => {
    if (!db || !team) throw new Error("Your team must be connected to assign franchise-tag rights.");
    const database = db;
    await runTransaction(database, async (transaction) => {
      const teamRef = doc(database, "leagues", league.id, "teams", team.id);
      const leagueRef = doc(database, "leagues", league.id);
      const playerRef = doc(database, "leagues", league.id, "pool", player.id);
      const [teamSnapshot, leagueSnapshot, playerSnapshot] = await Promise.all([
        transaction.get(teamRef),
        transaction.get(leagueRef),
        transaction.get(playerRef),
      ]);
      if (!teamSnapshot.exists() || !leagueSnapshot.exists() || !playerSnapshot.exists()) {
        throw new Error("Team, league, or player data could not be found.");
      }
      const currentTeam = { id: teamSnapshot.id, ...teamSnapshot.data() } as Team;
      const currentLeague = leagueSnapshot.data() as League;
      const currentPlayer = playerSnapshot.data() as PoolPlayer;
      if (currentLeague.seasonStarted) throw new Error("Franchise tags are locked once the season starts.");
      const eligibleTeamId = currentPlayer.tagEligibleTeamId ?? currentPlayer.matchTeamId;
      if (eligibleTeamId !== currentTeam.id) {
        throw new Error("Only the former team can assign matching rights to this expired player.");
      }

      const seasonKey = String(currentLeague.season);
      const currentlyTaggedIds = [...new Set(currentTeam.franchiseTagsBySeason?.[seasonKey] ?? [])];
      const isTagged = currentPlayer.matchTeamId === currentTeam.id;
      if (!isTagged && currentPlayer.matchTeamId) {
        throw new Error("Another team already holds matching rights to this player.");
      }
      if (!isTagged && currentlyTaggedIds.length >= 3) {
        throw new Error("A team can assign no more than three franchise tags per season.");
      }
      const nextTaggedIds = isTagged
        ? currentlyTaggedIds.filter((id) => id !== currentPlayer.id)
        : [...new Set([...currentlyTaggedIds, currentPlayer.id])];
      transaction.update(teamRef, {
        franchiseTagsBySeason: {
          ...currentTeam.franchiseTagsBySeason,
          [seasonKey]: nextTaggedIds,
        },
      });
      transaction.update(playerRef, {
        matchTeamId: isTagged ? deleteField() : currentTeam.id,
        ...(currentPlayer.tagEligibleTeamId ? {} : { tagEligibleTeamId: currentTeam.id }),
      });
    });
  }, player.matchTeamId === team?.id ? "Franchise tag removed." : "Franchise tag applied.");
  const claim = (player: PoolPlayer) => void run(async () => {
    if (!db || !team) throw new Error("Your team must be connected to claim players.");
    const database = db;
    if (league.waiversLocked) throw new Error("Waivers are locked until both drafts are complete.");
    if (!hasRoomForPlayer(team, league)) throw new Error("Your active roster is full.");
    if (!Number.isFinite(waiverBid) || waiverBid < 1) throw new Error("Waiver claims must be at least $1.");
    const claimed: Player = { ...player, salary: waiverBid, yearsRemaining: 1, contractEndSeason: league.season, status: "active", acquisition: "waiver", rookie: player.rookie, tagEligible: false };
    if (capUsed(team, league.season) + waiverBid > league.salaryCap) throw new Error("Your waiver bid exceeds available cap/FAAB.");
    await runTransaction(database, async (transaction) => {
      const teamRef = doc(database, "leagues", league.id, "teams", team.id);
      const playerRef = doc(database, "leagues", league.id, "pool", player.id);
      const leagueRef = doc(database, "leagues", league.id);
      const [current, poolCurrent, leagueCurrent] = await Promise.all([transaction.get(teamRef), transaction.get(playerRef), transaction.get(leagueRef)]);
      if (!current.exists() || !poolCurrent.exists() || !leagueCurrent.exists()) throw new Error("League, player, or team no longer exists.");
      const currentLeague = { id: leagueCurrent.id, ...leagueCurrent.data() } as League;
      if (currentLeague.waiversLocked) throw new Error("Waivers are locked until both drafts are complete.");
      if (currentLeague.season !== league.season) throw new Error("The season changed. Review the player and try again.");
      const currentTeam = { id: current.id, ...current.data() } as Team;
      if (!hasRoomForPlayer(currentTeam, currentLeague) || capUsed(currentTeam, currentLeague.season) + waiverBid > currentLeague.salaryCap) throw new Error("Your roster or cap changed; claim is no longer available.");
      if ((poolCurrent.data() as PoolPlayer).matchTeamId) {
        throw new Error("This player has franchise-tag matching rights and must be acquired through the free-agent auction.");
      }
      transaction.update(teamRef, { players: [...currentTeam.players, claimed] });
      transaction.delete(playerRef);
    });
  }, `${player.name} claimed on a one-year waiver contract.`);
  const franchiseTagIds = new Set([
    ...(team?.franchiseTagsBySeason?.[String(league.season)] ?? []),
    ...(team?.players
      .filter((player) => player.tagged && (player.taggedSeason ?? league.season) === league.season)
      .map((player) => player.id) ?? []),
  ]);
  const visiblePlayers = [
    ...filtered.slice(0, 200),
    ...filtered.slice(200).filter((player) =>
      player.tagEligibleTeamId === team?.id || player.matchTeamId === team?.id,
    ),
  ];
  return <div className="view-stack"><section className="panel"><div className="panel-heading"><div><p className="eyebrow">SLEEPER PLAYER POOL</p><h3>Find your next move</h3></div><span className="count-pill">{availablePlayers.length} loaded</span></div><div className="market-controls"><div className="searchbox"><Search size={16} /><input placeholder="Search players or NFL team…" value={query} onChange={(e) => setQuery(e.target.value)} /></div><select value={position} onChange={(e) => setPosition(e.target.value)}><option>All</option>{marketPositions.map((pos) => <option key={pos}>{pos}</option>)}</select><select value={filter} onChange={(e) => setFilter(e.target.value as typeof filter)}><option value="all">All players</option><option value="rookie">Rookies</option><option value="watchlist">My watchlist</option></select><select aria-label="Sort player pool" value={poolSort} onChange={(e) => setPoolSort(e.target.value as PoolSort)}><option value="adp">Sort: ADP</option><option value="ppr">Sort: PPR season points</option></select></div>
    {league.waiversLocked && <p className="table-note" role="status">Waiver claims are locked until the rookie and free-agent drafts are complete.</p>}
    <div className="table-wrap"><table><thead><tr><th>Player</th><th>Position</th><th>Team</th><th>ADP*</th><th>{league.season} PPR points</th><th>Watchlist / max offer</th><th>Waiver bid (FAAB)</th></tr></thead><tbody>
      {visiblePlayers.map((player) => {
        const taggedByMyTeam = player.matchTeamId === team?.id;
        const canTagExpiredPlayer = !!team && (player.tagEligibleTeamId === team.id || taggedByMyTeam);
        const tagDisabled = league.seasonStarted ||
          (!taggedByMyTeam && (franchiseTagIds.size >= 3 || !!player.matchTeamId));
        return <tr key={player.id}><td><div className="player-cell"><span className={`position-chip ${player.position}`}>{player.position}</span><b>{player.name}</b>{player.rookie && <span className="rookie-pill"><Star size={10} /> ROOKIE</span>}{taggedByMyTeam && <span className="tag-pill">TAGGED</span>}</div></td><td>{player.position}</td><td>{player.nflTeam || "—"}</td><td>{displayAdp(hasCurrentSeasonData ? playerAdp(player) : player.searchRank ?? player.adp)}</td><td>{hasCurrentSeasonProjections ? formatPoints(player.projectedSeasonPointsPpr) : "—"}</td><td><div className="watch-cell"><button className={player.id in watchlist ? "star-button active" : "star-button"} onClick={() => toggleWatch(player)} aria-label="Toggle watchlist"><Star size={16} /></button><input placeholder="Max $" defaultValue={watchlist[player.id] ?? ""} onBlur={(e) => player.id in watchlist && setNote(player, e.target.value)} /></div></td><td><div className="watch-cell"><input aria-label="Waiver bid" type="number" min="1" max={team ? Math.max(1, league.salaryCap - capUsed(team, league.season)) : 1} value={waiverBid} onChange={(e) => setWaiverBid(Number(e.target.value))} />{canTagExpiredPlayer && <button className="quiet-button" disabled={tagDisabled} title={taggedByMyTeam ? "Remove franchise tag" : league.seasonStarted ? "Tags are locked once the season starts" : franchiseTagIds.size >= 3 ? "Maximum of 3 franchise tags per season reached" : "Assign matching rights"} onClick={() => toggleFranchiseTag(player)}>{taggedByMyTeam ? "Remove tag" : "Franchise tag"}</button>}<button className="quiet-button" disabled={!team || !!player.matchTeamId || !!league.waiversLocked} title={league.waiversLocked ? "Waivers are locked until both drafts are complete" : player.matchTeamId ? "Tagged players must be acquired through the free-agent auction" : "Claim player"} onClick={() => claim(player)}>Claim</button></div></td></tr>;
      })}
      {!filtered.length && <tr><td colSpan={7}><EmptyState title={poolLoading ? "Loading player pool" : "No players found"} text={poolLoading ? "Loading the first page of players." : availablePlayers.length ? (poolHasMore ? "Try another search or load more players." : "Try a different search or filter.") : "Ask the commissioner to refresh the Sleeper player pool."} /></td></tr>}</tbody></table></div>{poolHasMore && <div className="pool-pagination"><button className="quiet-button" disabled={poolLoadingMore} onClick={() => void loadMorePool()}>{poolLoadingMore ? "Loading more players…" : `Load more players (${pool.length} loaded)`}</button></div>}<p className="table-note">Search and sorting apply to loaded players; load more to include additional players. *ADP comes from Sleeper’s projections for the league season; Sleeper search rank is shown if season ADP is unavailable. Season points total Sleeper’s regular-season weekly projections. Tag expired players here before the season starts; the former team receives matching rights. Waiver claims use your bid as the one-year salary/FAAB amount.</p></section></div>;
}

function ContractsView({ league, teams, email, targets, run }: { league: League; teams: Team[]; email: string; targets: Record<string, boolean>; run: (action: () => Promise<void>, success?: string) => Promise<void> }) {
  const [query, setQuery] = useState("");
  const [position, setPosition] = useState("All");
  const [targetsOnly, setTargetsOnly] = useState(false);
  const [sort, setSort] = useState<ContractSort>("position");
  const players = useMemo(() => contractPlayers(teams, league.season, query, position, targetsOnly, targets, sort), [teams, league.season, query, position, targetsOnly, targets, sort]);
  const exportContracts = () => void run(async () => {
    const url = URL.createObjectURL(new Blob([contractsCsv(teams, league.season, targets)], { type: "text/csv;charset=utf-8" }));
    try {
      const link = document.createElement("a");
      link.href = url;
      link.download = `contracts-${league.season}.csv`;
      link.click();
    } finally {
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  });
  const toggleTarget = (player: Player) => void run(async () => {
    if (!db) throw new Error("The database is not available.");
    const ref = doc(db, "leagues", league.id, "watchlists", email);
    await runTransaction(db, async (transaction) => {
      const snapshot = await transaction.get(ref);
      const current: Record<string, boolean> = snapshot.exists() ? snapshot.data().tradeTargets ?? {} : {};
      const next = { ...current };
      if (next[player.id]) delete next[player.id];
      else next[player.id] = true;
      transaction.set(ref, { tradeTargets: next }, { mergeFields: ["tradeTargets"] });
    });
  });
  return <div className="view-stack"><section className="panel">
    <div className="panel-heading"><div><p className="eyebrow">LEAGUE-WIDE</p><h3>Player contracts</h3></div><div className="contracts-heading-actions"><span className="count-pill">{players.length} players</span><button type="button" className="quiet-button" onClick={exportContracts}>Export CSV</button></div></div>
    <div className="market-controls contracts-controls">
      <div className="searchbox"><Search size={16} /><input aria-label="Search contracts" placeholder="Search player, NFL team, or owner…" value={query} onChange={(event) => setQuery(event.target.value)} /></div>
      <select aria-label="Filter by position" value={position} onChange={(event) => setPosition(event.target.value)}><option>All</option>{rosterPositionOrder.map((item) => <option key={item}>{item}</option>)}</select>
      <select aria-label="Sort contracts" value={sort} onChange={(event) => setSort(event.target.value as ContractSort)}><option value="position">Sort: Position</option><option value="name">Sort: Name</option><option value="salary">Sort: Salary</option><option value="years">Sort: Years remaining</option></select>
      <label className="check-label"><input type="checkbox" checked={targetsOnly} onChange={(event) => setTargetsOnly(event.target.checked)} /> My targets</label>
    </div>
    <div className="table-wrap"><table><thead><tr><th>Player</th><th>NFL team</th><th>Rostered by</th><th>Status</th><th>Salary / year</th><th>Years left</th><th>Ends after</th><th>Remaining value</th><th>Trade target</th></tr></thead><tbody>
      {players.map(({ team, player }) => <tr key={`${team.id}-${player.id}`}><td><div className="player-cell"><span className={`position-chip ${player.position}`}>{player.position}</span><b>{player.name}</b>{player.onTradeBlock && <span className="trade-block-pill">TRADE BLOCK</span>}</div></td><td>{player.nflTeam || "—"}</td><td>{team.name}</td><td>{player.status === "active" ? "Active" : player.status}</td><td>{money(player.salary)}</td><td>{player.yearsRemaining}</td><td>{player.contractEndSeason}</td><td>{money(player.salary * player.yearsRemaining)}</td><td><button className={targets[player.id] ? "star-button active" : "star-button"} aria-label={`${targets[player.id] ? "Remove" : "Add"} ${player.name} ${targets[player.id] ? "from" : "as"} trade target`} aria-pressed={!!targets[player.id]} onClick={() => toggleTarget(player)}><Star size={16} /></button></td></tr>)}
      {!players.length && <tr><td colSpan={9}><EmptyState title="No contracts found" text="Try a different search or filter." /></td></tr>}
    </tbody></table></div>
    <p className="table-note">Remaining value is annual salary multiplied by years left. CSV export includes all current contracts sorted by position, regardless of filters. Targets are separate from the league-wide trade block and visible only to you and the commissioner.</p>
  </section></div>;
}

function DraftRoom({ league, teams, pool, draft, myTeam, email, commissioner, canManageAllTeams, visible, poolHasMore, poolLoading, poolLoadingMore, loadMorePool, run }: { league: League; teams: Team[]; pool: PoolPlayer[]; draft: DraftState; myTeam: Team | null; email: string; commissioner: boolean; canManageAllTeams: boolean; visible: boolean; poolHasMore: boolean; poolLoading: boolean; poolLoadingMore: boolean; loadMorePool: () => Promise<void>; run: (action: () => Promise<void>, success?: string) => Promise<void> }) {
  const [playerId, setPlayerId] = useState("");
  const [amount, setAmount] = useState(1);
  const [years, setYears] = useState(1);
  const [bidStep, setBidStep] = useState(1);
  const [playerSearch, setPlayerSearch] = useState("");
  const [poolSort, setPoolSort] = useState<PoolSort>("adp");
  const [clock, setClock] = useState(Date.now());
  const auction = draft.auction;
  const hasCurrentSeasonData = league.sleeperProjectionSeason === String(league.season) &&
    league.sleeperProjectionDataVersion === sleeperPoolDataVersion;
  const hasCurrentSeasonProjections = hasCurrentSeasonData && league.sleeperProjectionPointsAvailable === true;
  const decision = auction;
  useEffect(() => {
    if (!auction?.biddingDeadline && !auction?.matchDeadline) return;
    const timer = window.setInterval(() => setClock(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [auction?.biddingDeadline, auction?.matchDeadline]);
  const roundPickOrder = draft.pickOrder?.length ? draft.pickOrder : rookieDraftOrder(teams, league.season, draft.round, league);
  const currentPickIndex = draft.currentPickIndex ?? 0;
  const expectedPickerId = roundPickOrder[currentPickIndex];
  const ownPick = !!myTeam && expectedPickerId === myTeam.id;
  const annualMaxBid = myTeam ? maxAnnualSalary(myTeam, league, years) : 0;
  const isMatchOwner = !!myTeam && auction && (auction.matchTeamId === myTeam.id || auction.rookiePickOwnerId === myTeam.id);
  const blockedBid = !!myTeam && !!auction && (auction.matchTeamId === myTeam.id || auction.rookiePickOwnerId === myTeam.id);
  const start = (kind: "freeAgent" | "rookie") => void run(async () => {
    if (!db || !myTeam) throw new Error("A team is required to nominate.");
    const database = db;
    await runTransaction(database, async (transaction) => {
      const draftRef = doc(database, "leagues", league.id, "draft", "current");
      const teamRef = doc(database, "leagues", league.id, "teams", myTeam.id);
      const playerRef = doc(database, "leagues", league.id, "pool", playerId);
      const [draftSnap, teamSnap, playerSnap] = await Promise.all([transaction.get(draftRef), transaction.get(teamRef), transaction.get(playerRef)]);
      if (!draftSnap.exists() || !teamSnap.exists() || !playerSnap.exists()) throw new Error("Draft data changed. Refresh and retry.");
      const currentDraft = draftSnap.data() as DraftState;
      const currentTeam = { id: teamSnap.id, ...teamSnap.data() } as Team;
      const player = { id: playerSnap.id, ...playerSnap.data() } as PoolPlayer;
      if (currentDraft.auction) throw new Error("Another player is already on the block.");
      if (!hasRoomForPlayer(currentTeam, league)) throw new Error("Your active roster is full.");
      if (maxAnnualSalary(currentTeam, league, 1) < 1) throw new Error("You need at least $1 of cap space to nominate a player.");
      const pickOrder = currentDraft.pickOrder ?? [];
      const pickIndex = currentDraft.currentPickIndex ?? 0;
      if (kind === "rookie" && !pickOrder.length) throw new Error("The commissioner must configure and reopen the rookie draft before a player can be nominated.");
      if (kind === "rookie" && pickOrder[pickIndex] !== currentTeam.id) throw new Error(`It is ${teams.find((item) => item.id === pickOrder[pickIndex])?.name ?? "another team's"} turn to nominate.`);
      if (kind === "rookie" && (!player.rookie || player.position === "DB")) {
        throw new Error("Only non-DB rookies are eligible for the rookie draft.");
      }
      if (kind === "freeAgent" && !currentDraft.freeAgentOpen) throw new Error("The free agent draft is closed.");
      if (kind === "rookie" && !currentDraft.rookieOpen) throw new Error("The rookie draft is closed.");
      transaction.update(draftRef, {
        auction: {
          kind, status: "bidding", player, bids: [],
          topBid: { teamId: currentTeam.id, amount: 0, email, at: Date.now() },
          biddingDeadline: Date.now() + 20_000,
          ...(player.matchTeamId ? { matchTeamId: player.matchTeamId } : {}),
          ...(kind === "rookie" ? { rookiePickOwnerId: currentTeam.id } : {}),
        },
        lastActorEmail: email,
      });
    });
  }, "Player nominated.");
  const bid = () => void run(async () => {
    if (!db || !myTeam || !auction) throw new Error("No active auction.");
    const database = db;
    await runTransaction(database, async (transaction) => {
      const draftRef = doc(database, "leagues", league.id, "draft", "current");
      const teamRef = doc(database, "leagues", league.id, "teams", myTeam.id);
      const [draftSnap, teamSnap] = await Promise.all([transaction.get(draftRef), transaction.get(teamRef)]);
      if (!draftSnap.exists() || !teamSnap.exists()) throw new Error("Draft data changed. Refresh and retry.");
      const currentDraft = draftSnap.data() as DraftState;
      const currentAuction = currentDraft.auction;
      const currentTeam = { id: teamSnap.id, ...teamSnap.data() } as Team;
      if (!currentAuction || currentAuction.status !== "bidding") throw new Error("The auction is no longer accepting bids.");
      if (currentAuction.matchTeamId === currentTeam.id || currentAuction.rookiePickOwnerId === currentTeam.id) throw new Error("You own the matching or rookie-pick rights and cannot bid.");
      if (!hasRoomForPlayer(currentTeam, league)) throw new Error("Your active roster is full.");
      if ((currentAuction.biddingDeadline ?? 0) <= Date.now()) throw new Error("The bidding clock expired. Wait for the auction to close.");
      const stepAmount = Math.ceil(Math.max(league.bidIncrement, bidStep) / bidStep) * bidStep;
      const minimum = currentAuction.topBid.amount + stepAmount;
      if (amount < minimum) throw new Error(`Your bid must be at least ${money(minimum)}.`);
      if ((amount - currentAuction.topBid.amount) % bidStep !== 0) throw new Error(`Your bid must increase by a multiple of ${money(bidStep)}.`);
      if (maxAnnualSalary(currentTeam, league, years) < amount) throw new Error("This bid exceeds your available cap space over the selected contract term.");
      const bidAt = Date.now();
      const nextBid = { teamId: currentTeam.id, amount, email, at: bidAt, years };
      transaction.update(draftRef, {
        auction: {
          ...currentAuction,
          bids: [...currentAuction.bids, nextBid],
          topBid: nextBid,
          biddingDeadline: bidAt + 10_000,
        },
        lastActorEmail: email,
      });
    });
  }, "Bid placed.");
  const closeBidding = (automatic = false) => run(async () => {
    if (!db || !auction) return;
    const database = db;
    await runTransaction(database, async (transaction) => {
      const draftRef = doc(database, "leagues", league.id, "draft", "current");
      const draftSnap = await transaction.get(draftRef);
      if (!draftSnap.exists()) throw new Error("Draft data changed. Refresh and retry.");
      const currentDraft = draftSnap.data() as DraftState;
      const currentAuction = currentDraft.auction;
      if (!currentAuction || currentAuction.status !== "bidding") {
        if (automatic) return;
        throw new Error("This auction is not accepting bids.");
      }
      if ((currentAuction.biddingDeadline ?? 0) > Date.now()) {
        if (automatic) return;
        throw new Error("The bidding clock is still running.");
      }
      transaction.update(draftRef, { auction: closeAuction(currentAuction, league.matchMinutes ?? 5, Date.now()), lastActorEmail: email });
    });
  }, automatic ? undefined : "Bidding closed.");
  const resolveMatch = (accept: boolean) => void run(async () => {
    if (!db || !auction || !myTeam) return;
    if (!isMatchOwner || auction.status !== "matching") throw new Error("You do not hold these match rights.");
    const database = db;
    await runTransaction(database, async (transaction) => {
      const draftRef = doc(database, "leagues", league.id, "draft", "current");
      const teamRef = doc(database, "leagues", league.id, "teams", myTeam.id);
      const [draftSnap, teamSnap] = await Promise.all([transaction.get(draftRef), transaction.get(teamRef)]);
      if (!draftSnap.exists() || !teamSnap.exists()) throw new Error("Draft data changed. Refresh and retry.");
      const currentDraft = draftSnap.data() as DraftState;
      const currentAuction = currentDraft.auction;
      const currentTeam = { id: teamSnap.id, ...teamSnap.data() } as Team;
      if (!currentAuction || currentAuction.status !== "matching" || currentAuction.matchingTeamId !== currentTeam.id || currentAuction.player.id !== auction.player.id) throw new Error("You no longer hold these match rights.");
      if (currentAuction.matchDeadline && currentAuction.matchDeadline < Date.now()) throw new Error("The matching deadline has passed.");
      if (currentAuction.matchDecision) throw new Error("A match decision has already been recorded.");
      const offer = Math.round(currentAuction.topBid.amount * (currentAuction.kind === "rookie" ? 0.9 : 1) * 100) / 100;
      const contractYears = currentAuction.topBid.years ?? 1;
      if (accept && maxAnnualSalary(currentTeam, league, contractYears) < offer) throw new Error("You do not have enough cap space over the contract term to match.");
      transaction.update(draftRef, { auction: { ...currentAuction, matchingTeamId: currentTeam.id, matchDecision: accept ? "matched" : "declined", matchOffer: offer, matchYears: contractYears }, lastActorEmail: email });
    });
  }, accept ? "Offer matched." : "Match declined.");
  const complete = (automatic = false) => run(async () => {
    if (!db || !auction) return;
    const database = db;
    await runTransaction(database, async (transaction) => {
      const draftRef = doc(database, "leagues", league.id, "draft", "current");
      const draftSnap = await transaction.get(draftRef);
      if (!draftSnap.exists()) throw new Error("Draft data changed. Refresh and retry.");
      const currentDraft = draftSnap.data() as DraftState;
      const currentAuction = currentDraft.auction;
      if (!currentAuction || currentAuction.player.id !== auction.player.id || currentAuction.status !== "matching") {
        if (automatic) return;
        throw new Error("The auction has changed; refresh and try again.");
      }
      if (currentAuction.matchingTeamId && !currentAuction.matchDecision && (currentAuction.matchDeadline ?? 0) > Date.now()) {
        if (automatic) return;
        throw new Error("The matching window has not expired.");
      }
      const award = auctionAward(currentAuction, Date.now());
      const teamRef = doc(database, "leagues", league.id, "teams", award.teamId);
      const poolRef = doc(database, "leagues", league.id, "pool", currentAuction.player.id);
      const currentPickOrder = currentDraft.pickOrder ?? [];
      const currentIndex = currentDraft.currentPickIndex ?? 0;
      if (currentAuction.kind === "rookie" && (!currentAuction.rookiePickOwnerId || currentPickOrder[currentIndex] !== currentAuction.rookiePickOwnerId)) {
        throw new Error("The rookie pick order changed before the player could be awarded.");
      }
      const needsNextRound = currentAuction.kind === "rookie" && currentIndex + 1 === currentPickOrder.length && currentDraft.round < 3;
      if (needsNextRound && !teams.some((team) => team.id === award.teamId)) throw new Error("Team data is still loading. Retrying the award.");
      const [teamSnap, poolSnap, leagueSnap, ...teamSnaps] = await Promise.all([
        transaction.get(teamRef),
        transaction.get(poolRef),
        transaction.get(doc(database, "leagues", league.id)),
        ...(needsNextRound ? teams.map((team) => transaction.get(doc(database, "leagues", league.id, "teams", team.id))) : []),
      ]);
      if (!teamSnap.exists() || !leagueSnap.exists()) throw new Error("Draft data changed. Refresh and retry.");
      if (!poolSnap.exists()) throw new Error("This player is no longer available to award.");
      const latest = { id: teamSnap.id, ...teamSnap.data() } as Team;
      if (!canManageAllTeams && emailKey(latest.ownerEmail) !== email) return;
      const currentLeague = { id: leagueSnap.id, ...leagueSnap.data() } as League;
      if (currentLeague.season !== league.season) throw new Error("The season changed before the player could be awarded.");
      if (!hasRoomForPlayer(latest, currentLeague) || maxAnnualSalary(latest, currentLeague, award.years) < award.salary) throw new Error("Winner’s roster or cap is no longer eligible.");
      if (teamSnaps.some((snapshot) => !snapshot.exists())) throw new Error("A team was removed while advancing the draft.");
      const currentTeams = teamSnaps.map((snapshot) => ({ id: snapshot.id, ...snapshot.data() }) as Team);
      const player: Player = { ...currentAuction.player, salary: award.salary, yearsRemaining: award.years, contractEndSeason: currentLeague.season + award.years - 1, status: "active", acquisition: currentAuction.kind === "rookie" ? "rookie" : "auction", rookie: currentAuction.player.rookie, tagEligible: currentAuction.kind !== "rookie" };
      transaction.update(teamRef, { players: [...latest.players, player] });
      transaction.delete(poolRef);
      transaction.update(draftRef, {
        auction: null,
        ...(currentAuction.kind === "rookie" ? advanceRookiePick(currentDraft, currentTeams, currentLeague) : {}),
        awardedPlayers: [...(currentDraft.awardedPlayers ?? []), {
          teamId: award.teamId,
          player: currentAuction.player,
          ...(currentAuction.kind === "rookie" ? {
            rookiePick: { round: currentDraft.round, index: currentIndex, ownerTeamId: currentPickOrder[currentIndex] },
          } : {}),
        }],
        lastActorEmail: email,
      });
    });
  }, automatic ? undefined : "Player awarded and roster updated.");
  useEffect(() => {
    if (!auction || auction.status !== "bidding") return;
    let active = true;
    let timer: number;
    const attempt = async () => {
      await closeBidding(true);
      if (active) timer = window.setTimeout(attempt, 5000);
    };
    timer = window.setTimeout(attempt, Math.max(0, (auction.biddingDeadline ?? 0) - Date.now()));
    return () => { active = false; window.clearTimeout(timer); };
  }, [auction?.player.id, auction?.status, auction?.biddingDeadline]);
  useEffect(() => {
    if (!auction || auction.status !== "matching") return;
    const winnerId = auction.matchDecision === "matched" ? auction.matchingTeamId : auction.topBid.teamId;
    const winner = teams.find((team) => team.id === winnerId);
    if (!canManageAllTeams && (!winner || emailKey(winner.ownerEmail) !== email)) return;
    const hasPendingRights = !!auction.matchingTeamId && !decision?.matchDecision;
    const deadline = hasPendingRights ? auction.matchDeadline ?? Date.now() : Date.now();
    let active = true;
    let timer: number;
    const attempt = async () => {
      await complete(true);
      if (active) timer = window.setTimeout(attempt, 5000);
    };
    timer = window.setTimeout(attempt, Math.max(0, deadline - Date.now()));
    return () => { active = false; window.clearTimeout(timer); };
  }, [auction?.player.id, auction?.status, auction?.matchingTeamId, auction?.matchDeadline, auction?.topBid.teamId, decision?.matchDecision, teams, canManageAllTeams, email]);
  const openDraft = (kind: "rookie" | "freeAgent", isOpen: boolean) => void run(async () => {
    if (!db) return;
    const database = db;
    await runTransaction(database, async (transaction) => {
      const ref = doc(database, "leagues", league.id, "draft", "current");
      const snapshot = await transaction.get(ref);
      const current = snapshot.exists() ? snapshot.data() as DraftState : emptyDraft;
      if (current.auction) throw new Error("Finish the active auction first.");
      if (kind === "freeAgent" && isOpen && !current.rookieComplete) throw new Error("Complete the rookie draft before opening free agency.");
      if (kind === "freeAgent" && isOpen && current.freeAgentComplete) throw new Error("The free-agent draft is already marked complete.");
      if (kind === "rookie" && isOpen && current.rookieComplete) throw new Error("The rookie draft is already marked complete.");
      const pickOrder = rookieDraftOrder(teams, league.season, current.round, league);
      const sameOrder = pickOrder.length === (current.pickOrder?.length ?? 0) &&
        pickOrder.every((teamId, index) => teamId === current.pickOrder?.[index]);
      transaction.set(ref, {
        ...current,
        [kind === "rookie" ? "rookieOpen" : "freeAgentOpen"]: isOpen,
        ...(kind === "rookie" && isOpen ? {
          rookieComplete: false,
          pickOrder,
          currentPickIndex: sameOrder ? current.currentPickIndex ?? 0 : 0,
        } : {}),
        lastActorEmail: email,
      });
    });
  }, `${kind === "rookie" ? "Rookie" : "Free agent"} draft ${isOpen ? "opened" : "closed"}.`);
  const completeFreeAgentDraft = () => void run(async () => {
    if (!db) throw new Error("The database is not available.");
    const database = db;
    await runTransaction(database, async (transaction) => {
      const draftRef = doc(database, "leagues", league.id, "draft", "current");
      const leagueRef = doc(database, "leagues", league.id);
      const [draftSnapshot, leagueSnapshot] = await Promise.all([transaction.get(draftRef), transaction.get(leagueRef)]);
      if (!draftSnapshot.exists() || !leagueSnapshot.exists()) throw new Error("Draft or league data could not be found.");
      const current = draftSnapshot.data() as DraftState;
      if (leagueSnapshot.data().season !== league.season) throw new Error("The season changed. Refresh and retry.");
      if (leagueSnapshot.data().seasonAdvancing || leagueSnapshot.data().draftResetting) throw new Error("Wait for season advancement or draft reset to finish.");
      if (current.freeAgentComplete) throw new Error("The free-agent draft is already complete.");
      if (!canCompleteFreeAgentDraft(current)) throw new Error("Complete the rookie draft, close the free-agent draft, and finish any active auction first.");
      transaction.update(draftRef, { freeAgentComplete: true, lastActorEmail: email });
      transaction.update(leagueRef, { waiversLocked: false });
    });
  }, "Free-agent draft completed. Waiver claims are unlocked.");
  const completeRookieDraft = () => void run(async () => {
    if (!db || draft.rookieOpen || draft.round !== 3) throw new Error("Close the rookie draft after round three before marking it complete.");
    if (currentPickIndex < roundPickOrder.length) throw new Error("Every rookie pick in round three must be awarded before completing the draft.");
    await updateDoc(doc(db, "leagues", league.id, "draft", "current"), { rookieComplete: true, freeAgentOpen: false, lastActorEmail: email });
  }, "Rookie draft completed. Free agency can now open.");
  const advanceRookieRound = (nextRound: number) => void run(async () => {
    if (!db) throw new Error("The database is not available.");
    if (nextRound !== draft.round + 1 || nextRound > 3) throw new Error("Rookie draft rounds must be completed in order.");
    if (currentPickIndex < roundPickOrder.length) throw new Error("Every pick in this round must be awarded before advancing.");
    await updateDoc(doc(db, "leagues", league.id, "draft", "current"), {
      round: nextRound,
      pickOrder: rookieDraftOrder(teams, league.season, nextRound, league),
      currentPickIndex: 0,
      lastActorEmail: email,
    });
  });
  const resetDraft = () => {
    const confirmedAwards = draft.awardedPlayers ?? [];
    if (!window.confirm(`Reset the draft? This cancels any active auction, removes ${confirmedAwards.length} recorded award(s) from team rosters, returns those players to the pool, and resets the rookie draft to round 1. This cannot be undone.`)) return;
    void run(async () => {
      if (!db) throw new Error("The database is not available.");
      const database = db;
      await runTransaction(database, async (transaction) => {
        const leagueRef = doc(database, "leagues", league.id);
        const current = await transaction.get(leagueRef);
        if (!current.exists() || current.data().season !== league.season || current.data().seasonAdvancing) throw new Error("The season changed or is advancing. Refresh and retry.");
        transaction.update(leagueRef, { waiversLocked: true, draftResetting: true });
      });
      const draftRef = doc(database, "leagues", league.id, "draft", "current");
      const draftSnapshot = await getDoc(draftRef);
      if (!draftSnapshot.exists()) throw new Error("Draft data could not be found.");
      const currentDraft = draftSnapshot.data() as DraftState;
      if (currentDraft.rookieComplete && !currentDraft.awardedPlayers) {
        throw new Error("This completed draft has no award history. For safety, its players cannot be identified for removal. Reset is available for drafts completed after award tracking is enabled.");
      }
      const awards = currentDraft.awardedPlayers ?? [];
      const matchesConfirmedAwards = awards.length === confirmedAwards.length &&
        awards.every((award, index) =>
          award.teamId === confirmedAwards[index].teamId &&
          award.player.id === confirmedAwards[index].player.id,
        );
      if (!matchesConfirmedAwards) throw new Error("Draft awards changed while confirming the reset. Please try again.");
      const teamSnapshots = await getDocs(collection(database, "leagues", league.id, "teams"));
      const currentTeams = new Map(teamSnapshots.docs.map((snapshot) => [
        snapshot.id,
        { id: snapshot.id, ...snapshot.data() } as Team,
      ]));
      const poolSnapshots = await Promise.all(awards.map(({ player }) =>
        getDoc(doc(database, "leagues", league.id, "pool", player.id)),
      ));
      const seenPlayerIds = new Set<string>();
      const playersByTeam = new Map<string, Set<string>>();

      awards.forEach((award, index) => {
        if (seenPlayerIds.has(award.player.id)) throw new Error(`Draft history contains a duplicate award for ${award.player.name}.`);
        seenPlayerIds.add(award.player.id);
        const team = currentTeams.get(award.teamId);
        if (!team) throw new Error(`Cannot reset ${award.player.name}: the original team no longer exists.`);
        const owningTeams = [...currentTeams.values()].filter((item) => item.players.some((player) => player.id === award.player.id));
        if (owningTeams.some((item) => item.id !== award.teamId)) {
          throw new Error(`Cannot reset ${award.player.name}: it has moved to another team.`);
        }
        if ([...currentTeams.values()].some((item) => item.deadContracts.some((contract) => contract.playerId === award.player.id))) {
          throw new Error(`Cannot reset ${award.player.name}: it has a dead contract that must be resolved first.`);
        }
        const isOnOriginalRoster = team.players.some((player) => player.id === award.player.id);
        if (!isOnOriginalRoster && !poolSnapshots[index].exists()) {
          throw new Error(`Cannot reset ${award.player.name}: it is no longer on the original roster or in the player pool.`);
        }
        if (isOnOriginalRoster) {
          const ids = playersByTeam.get(award.teamId) ?? new Set<string>();
          ids.add(award.player.id);
          playersByTeam.set(award.teamId, ids);
        }
      });

      for (let i = 0; i < awards.length; i += 450) {
        const batch = writeBatch(database);
        awards.slice(i, i + 450).forEach(({ player }) => {
          batch.set(doc(database, "leagues", league.id, "pool", player.id), player);
        });
        await batch.commit();
      }
      for (const [teamId, ids] of playersByTeam) {
        await runTransaction(database, async (transaction) => {
          const teamRef = doc(database, "leagues", league.id, "teams", teamId);
          const teamSnapshot = await transaction.get(teamRef);
          if (!teamSnapshot.exists()) throw new Error("A team was removed while resetting the draft.");
          const team = { id: teamSnapshot.id, ...teamSnapshot.data() } as Team;
          if (team.deadContracts.some((contract) => ids.has(contract.playerId))) {
            throw new Error("A drafted player was cut while resetting. Resolve its dead contract first.");
          }
          const players = team.players.filter((player) => !ids.has(player.id));
          if (players.length !== team.players.length) transaction.update(teamRef, { players });
        });
      }
      await runTransaction(database, async (transaction) => {
        const latestDraftSnapshot = await transaction.get(draftRef);
        if (!latestDraftSnapshot.exists()) throw new Error("Draft data could not be found.");
        const latestAwards = (latestDraftSnapshot.data() as DraftState).awardedPlayers ?? [];
        const awardsUnchanged = latestAwards.length === awards.length &&
          latestAwards.every((award, index) =>
            award.teamId === awards[index].teamId &&
            award.player.id === awards[index].player.id,
          );
        if (!awardsUnchanged) throw new Error("Draft awards changed during reset. Run the reset again to include them.");
        transaction.set(draftRef, { ...emptyDraft, lastActorEmail: email });
        transaction.update(doc(database, "leagues", league.id), { draftResetting: false });
      });
    }, "Draft reset. Recorded draft awards were removed from rosters and returned to the player pool.");
  };
  const nominationPlayers = useMemo(() => {
    const search = playerSearch.trim().toLowerCase();
    const players = pool
      .filter((player) => !draft.rookieOpen || (player.rookie && player.position !== "DB"))
      .filter((player) => !search || `${player.name} ${player.position} ${player.nflTeam}`.toLowerCase().includes(search));
    if (poolSort === "adp") return players.sort((a, b) =>
      (hasCurrentSeasonData ? playerAdp(a) : a.searchRank ?? a.adp) -
        (hasCurrentSeasonData ? playerAdp(b) : b.searchRank ?? b.adp) ||
      a.name.localeCompare(b.name),
    );
    return hasCurrentSeasonProjections
      ? sortByProjection(players)
      : players.sort((a, b) => a.name.localeCompare(b.name));
  }, [pool, draft.rookieOpen, playerSearch, poolSort, hasCurrentSeasonData, hasCurrentSeasonProjections]);
  const teamName = (teamId: string) => teams.find((team) => team.id === teamId)?.name ?? "Unknown team";
  const stepAmount = Math.ceil(Math.max(league.bidIncrement, bidStep) / bidStep) * bidStep;
  const bidMinimum = (auction?.topBid.amount ?? 0) + stepAmount;
  const selectBidStep = (step: number) => {
    const topBid = auction?.topBid.amount ?? 0;
    const minimum = topBid + Math.ceil(Math.max(league.bidIncrement, step) / step) * step;
    setBidStep(step);
    setAmount((current) => current >= minimum && (current - topBid) % step === 0 ? current : minimum);
  };
  useEffect(() => {
    if (auction?.status === "bidding" && amount < bidMinimum) setAmount(bidMinimum);
  }, [auction?.status, bidMinimum, amount]);
  const secondsLeft = (deadline?: number) => deadline ? Math.max(0, Math.ceil((deadline - clock) / 1000)) : 0;
  const leading = !!myTeam && !!auction && (auction.bids.length > 0 || auction.status === "matching") && auction.topBid.teamId === myTeam.id;
  const holdsMatchRights = !!myTeam && !!auction && (auction.matchTeamId === myTeam.id || auction.rookiePickOwnerId === myTeam.id);
  const boardStatus = holdsMatchRights
    ? { className: "rights", text: "YOU HAVE MATCHING RIGHTS" }
    : !auction?.bids.length && auction?.status !== "matching"
      ? { className: "neutral", text: "NO BIDS YET" }
      : leading
        ? { className: "leading", text: "YOU'RE IN THE LEAD" }
        : { className: "trailing", text: "YOU ARE NOT LEADING" };
  const myCapSpace = myTeam ? league.salaryCap - capUsed(myTeam, league.season) : 0;
  const projectionSeasonLabel = !hasCurrentSeasonData
    ? `Season ${league.season} data not synced`
    : hasCurrentSeasonProjections
      ? `${league.season} season projections`
      : `Season ${league.season} totals not available from Sleeper`;
  const ownCurrentPickIndex = myTeam ? roundPickOrder.indexOf(myTeam.id) : -1;
  const ownCurrentPickPending = ownCurrentPickIndex >= currentPickIndex;
  const myNextPick = myTeam?.picks.filter((pick) =>
    pick.season === league.season &&
    (pick.round > draft.round || (pick.round === draft.round && ownCurrentPickPending)) &&
    pick.ownerTeamId === myTeam.id,
  ).sort((a, b) => a.round - b.round)[0];
  const draftBoard = rookieDraftBoard(teams, league, draft);
  if (!visible) return null;
  return <div className="view-stack"><div className="draft-banner"><div><p className="eyebrow">DRAFT ROOM</p><h2>Make every pick count.</h2><p>Rookie draft runs first. Fill to {league.rosterLimit} active roster spots in free agency.</p></div><div className="draft-status"><span className={draft.rookieOpen ? "open-pill" : "closed-pill"}>{draft.rookieOpen ? "ROOKIE OPEN" : "ROOKIE CLOSED"}</span><span className={draft.freeAgentOpen ? "open-pill" : "closed-pill"}>{draft.freeAgentOpen ? "FREE AGENT OPEN" : "FREE AGENT CLOSED"}</span></div></div>
    <div className="draft-summary">
      <div><span>Current cap space</span><strong>{myTeam ? money(myCapSpace) : "—"}</strong><small>{myTeam ? myTeam.name : "Link your team to participate"}</small></div>
      <div><span>Max bid · {years}-year term</span><strong>{myTeam ? money(annualMaxBid) : "—"}</strong><small>Annual salary, limited by future cap</small></div>
      <div><span>Your next rookie pick</span><strong>{myTeam ? myNextPick ? `Round ${myNextPick.round}` : "No picks remaining" : "—"}</strong><small>{draft.rookieOpen ? `Round ${draft.round}: ${expectedPickerId ? teamName(expectedPickerId) : "round complete"} is on the clock` : "Rookie draft order"}</small></div>
    </div>
    <section className="panel">
      <div className="panel-heading"><div><p className="eyebrow">ROOKIE DRAFT</p><h3>{league.season} draft board</h3></div></div>
      <div className="draft-board-wrap"><div className="draft-board">
        {draftBoard.map((round) => <div className="draft-board-round" key={round[0].round} style={{ gridTemplateColumns: `repeat(${round.length}, minmax(120px, 1fr))` }}>{round.map((pick) => <div className="draft-board-pick" key={pick.index}>
          <span>Round {pick.round} · Pick {pick.index + 1}</span>
          <b>{pick.ownerTeamId ? teamName(pick.ownerTeamId) : "Unassigned"}</b>
          <small>{pick.player ? pick.player.name : pick.completed ? "Result unavailable" : "Not drafted"}</small>
        </div>)}</div>)}
      </div></div>
      <p className="table-note">Each pick shows its owner and nominated player. Older awards without pick tracking may show result unavailable. The board resets for the new season.</p>
    </section>
    {auction ? <section className="auction-card"><div className="auction-heading"><div><p className="eyebrow">{auction.kind === "rookie" ? "ROOKIE AUCTION" : "FREE AGENT AUCTION"} · {auction.status.toUpperCase()}</p><h3>{auction.player.name}{auction.player.rookie && <span className="rookie-pill"><Star size={10} /> ROOKIE</span>}</h3><span>{auction.player.position} · {auction.player.nflTeam || "NFL team not listed"}</span></div><div className="auction-price"><span>{decision?.matchDecision === "matched" ? "MATCHED AT" : auction.bids.length || auction.status === "matching" ? "TOP BID" : "OPENING BID"}</span><strong>{money(decision?.matchOffer ?? auction.topBid.amount)}</strong><small>{auction.bids.length || auction.status === "matching" ? teamName(auction.topBid.teamId) : "No bids yet"}</small></div></div>
      <div className={`auction-status-banner ${boardStatus.className}`}><b>{boardStatus.text}</b><span>{auction.bids.length || auction.status === "matching" ? `${teamName(auction.topBid.teamId)} leads at ${money(auction.topBid.amount)} / year` : holdsMatchRights ? "You may match another team's offer after bidding closes." : "Be the first to bid."}</span></div>
      {auction.status === "bidding" && <div className="auction-clock"><span>BIDDING CLOSES IN</span><strong>{secondsLeft(auction.biddingDeadline)}s</strong><small>Starts at 20 seconds; each valid bid resets it to 10.</small></div>}
      {auction.status === "matching" && auction.matchingTeamId && <div className="auction-clock match-clock"><span>MATCH WINDOW</span><strong>{decision?.matchDecision ? "Decision recorded" : `${Math.floor(secondsLeft(auction.matchDeadline) / 60)}:${String(secondsLeft(auction.matchDeadline) % 60).padStart(2, "0")}`}</strong><small>{decision?.matchDecision ? "Awarding player…" : `Waiting for ${teamName(auction.matchingTeamId)} · ${new Date(auction.matchDeadline ?? Date.now()).toLocaleTimeString()}`}</small></div>}
      {auction.status === "bidding" ? <div className="bid-controls">{myTeam ? <>
        <div className="bid-input"><label>Your bid ($ / year)</label><input type="number" min={bidMinimum} max={annualMaxBid} step={bidStep} value={amount} onChange={(e) => setAmount(Number(e.target.value))} /><small>Current space {money(myCapSpace)} · max {money(annualMaxBid)} / year</small></div>
        <div className="bid-input"><label>Contract length</label><select value={years} onChange={(e) => setYears(Number(e.target.value))}>{[1, 2, 3, 4, 5].map((item) => <option key={item}>{item}</option>)}</select><small>Max offer covers all contract seasons.</small></div>
        <div className="bid-input"><label>Bid increment</label><div className="bid-step-buttons" role="group" aria-label="Bid increment">{[1, 5, 10].map((step) => <button type="button" key={step} className={bidStep === step ? "bid-step-button selected" : "bid-step-button"} aria-pressed={bidStep === step} onClick={() => selectBidStep(step)}>${step}</button>)}</div><small>Minimum next bid: {money(bidMinimum)}</small></div>
        <button className="primary" disabled={blockedBid || !hasRoomForPlayer(myTeam, league) || amount < bidMinimum || amount > annualMaxBid || (amount - auction.topBid.amount) % bidStep !== 0} onClick={bid}>Place bid <CircleDollarSign size={16} /></button>
        {blockedBid && <span className="muted">You hold matching rights and cannot bid; you may match after bidding closes.</span>}
        {commissioner && <button className="quiet-button" disabled={secondsLeft(auction.biddingDeadline) > 0} onClick={() => closeBidding()}>Close bidding</button>}
      </> : <p className="muted">Your account is not linked to a team.</p>}</div>
      : <div className="bid-controls">{decision?.matchDecision ? <span className="match-outcome">{decision.matchDecision === "matched" ? "Rights holder matched the offer. Awarding player…" : "Rights holder declined. Awarding player…"}</span> : auction.matchingTeamId === myTeam?.id ? <>
        <div className="bid-input"><label>Match contract</label><strong>{auction.topBid.years ?? 1} years · {money(auction.kind === "rookie" ? Math.round(auction.topBid.amount * 0.9 * 100) / 100 : auction.topBid.amount)} / year</strong><small>{auction.kind === "rookie" ? "Matched salary is discounted by 10%." : "Match the winning contract."}</small></div>
        <button className="primary" onClick={() => resolveMatch(true)}>Match offer</button><button className="quiet-button" onClick={() => resolveMatch(false)}>Decline</button>
      </> : <span className="muted">{auction.matchingTeamId ? `Awaiting ${teamName(auction.matchingTeamId)} to decide.` : "No match rights apply; player is being awarded."}</span>}</div>}
      {auction.bids.length > 0 && <div className="bid-history"><span>Recent bids</span>{auction.bids.slice(-4).reverse().map((entry, index) => <span key={`${entry.at}-${index}`}>{teamName(entry.teamId)} <b>{money(entry.amount)}</b></span>)}</div>}
    </section> : <section className="panel nomination-panel">
      <div className="panel-heading"><div><p className="eyebrow">NOMINATE A PLAYER</p><h3>{draft.rookieOpen ? "Rookie pick board" : "Available player board"}</h3></div><span className="count-pill">{pool.length} loaded</span></div>
      <div className="nomination-controls"><div className="searchbox"><Search size={16} /><input placeholder="Search name, position, or NFL team" value={playerSearch} onChange={(event) => setPlayerSearch(event.target.value)} /></div><select value={poolSort} onChange={(event) => setPoolSort(event.target.value as PoolSort)}><option value="adp">Sort: ADP</option><option value="ppr">Sort: PPR season points</option></select></div>
      <p className="table-note">{projectionSeasonLabel}. Points are season totals; *search rank is used when Sleeper has no ADP for this season. Search and sorting apply to loaded players.</p>
      {nominationPlayers.length ? <div className="nomination-board">{nominationPlayers.map((player) => {
        return <button type="button" className={`nomination-player-row ${playerId === player.id ? "selected" : ""}`} key={player.id} onClick={() => setPlayerId(player.id)}>
          <span className={`position-chip ${player.position}`}>{player.position}</span><span className="nomination-player-main"><span className="nomination-player-name"><b>{player.name}</b>{player.rookie && <span className="rookie-pill"><Star size={10} /> ROOKIE</span>}</span><small>{player.nflTeam || "NFL team not listed"}</small></span><span className="nomination-player-rank">{displayAdp(hasCurrentSeasonData ? playerAdp(player) : player.searchRank ?? player.adp)}<small>ADP*</small></span><span className="nomination-player-points">{hasCurrentSeasonProjections && typeof player.projectedSeasonPointsPpr === "number" ? player.projectedSeasonPointsPpr.toFixed(1) : "—"}<small>PPR pts</small></span>
        </button>;
      })}</div> : <EmptyState title={poolLoading ? "Loading player pool" : "No eligible players found"} text={poolLoading ? "Loading the first page of players." : pool.length ? (poolHasMore ? "Try another search or load more players." : "Try another search.") : "Ask the commissioner to refresh the Sleeper player pool."} />}
      {poolHasMore && <div className="pool-pagination"><button className="quiet-button" disabled={poolLoadingMore} onClick={() => void loadMorePool()}>{poolLoadingMore ? "Loading more players…" : `Load more players (${pool.length} loaded)`}</button></div>}
      {myTeam ? <div className="nomination-footer"><div><b>{myTeam.name}</b><small>{draft.rookieOpen ? (ownPick ? "You are on the clock." : `${expectedPickerId ? teamName(expectedPickerId) : "No team"} is on the clock.`) : `${money(myCapSpace)} current cap space · ${money(annualMaxBid)} max annual bid`}</small></div><button className="primary" disabled={!playerId || !hasRoomForPlayer(myTeam, league) || maxAnnualSalary(myTeam, league, 1) < 1 || (draft.rookieOpen && !ownPick)} onClick={() => start(draft.rookieOpen ? "rookie" : "freeAgent")}>Nominate selected <Award size={16} /></button>{!hasRoomForPlayer(myTeam, league) ? <span className="muted">Your active roster is full.</span> : maxAnnualSalary(myTeam, league, 1) < 1 && <span className="muted">You need $1 of cap space to nominate.</span>}</div> : <p className="muted">Ask the commissioner to link your email to a team to participate.</p>}
    </section>}
    {commissioner && <section className="panel">
      <div className="panel-heading"><div><p className="eyebrow">COMMISSIONER CONTROLS</p><h3>Draft settings</h3></div><Crown size={19} className="muted-icon" /></div>
      <div className="draft-toggle-row"><div><b>Rookie draft</b><small>Three rounds · one pick per team per round · sequential order{draft.rookieComplete ? " · completed" : ""}</small></div><button className={draft.rookieOpen ? "toggle on" : "toggle"} disabled={(draft.rookieComplete && !draft.rookieOpen) || !!auction} onClick={() => openDraft("rookie", !draft.rookieOpen)}><i /></button></div>
      <div className="draft-toggle-row"><div><b>Free agent draft</b><small>{draft.freeAgentComplete ? "Completed · waivers unlocked" : draft.rookieComplete ? "Close and mark complete to unlock waivers" : "Complete the three-round rookie draft first"}</small></div><button className={draft.freeAgentOpen ? "toggle on" : "toggle"} disabled={!!auction || (!!draft.freeAgentComplete && !draft.freeAgentOpen) || (!draft.rookieComplete && !draft.freeAgentOpen)} onClick={() => openDraft("freeAgent", !draft.freeAgentOpen)}><i /></button></div>
      {draft.rookieComplete && !draft.freeAgentComplete && <button className="primary" disabled={draft.freeAgentOpen || !!auction || draft.rookieOpen} onClick={completeFreeAgentDraft}>Mark free-agent draft complete <Check size={15} /></button>}
      <div className="draft-toggle-row"><div><b>Round</b><small>Advances automatically when all picks are awarded.</small></div><select value={draft.round} disabled={draft.rookieComplete || draft.rookieOpen || !!auction || draft.round >= 3} onChange={(e) => advanceRookieRound(Number(e.target.value))}>{[1, 2, 3].map((round) => <option key={round} disabled={round !== draft.round + 1 || currentPickIndex < roundPickOrder.length}>{round}</option>)}</select></div>
      {draft.round === 3 && !draft.rookieComplete && !draft.rookieOpen && currentPickIndex >= roundPickOrder.length && <button className="primary" onClick={completeRookieDraft}>Mark rookie draft complete <Check size={15} /></button>}
      <button className="danger-outline" disabled={draft.rookieComplete && !draft.awardedPlayers} onClick={resetDraft}>Reset draft for testing</button>
      {draft.rookieComplete && !draft.awardedPlayers && <p className="table-note">This completed draft predates award tracking and cannot be safely undone.</p>}
      <p className="table-note">Each player starts with 20 seconds; every valid bid resets the clock to 10 seconds. With no bids, the nominator wins at $1 for one year, subject to matching rights. Matching rights get {league.matchMinutes ?? 5} minutes. The winner or commissioner must have the app open to complete the award.</p>
    </section>}
    <section className="panel"><div className="panel-heading"><div><p className="eyebrow">DRAFT ORDER</p><h3>Round {draft.round} · nomination turns</h3></div><span className="count-pill">{Math.max(0, roundPickOrder.length - currentPickIndex)} picks left</span></div><div className="pick-order-list">{roundPickOrder.map((teamId, index) => {
      const team = teams.find((item) => item.id === teamId);
      if (!team) return null;
      const completed = index < currentPickIndex;
      const onClock = index === currentPickIndex;
      return <div className={`pick-order-row ${onClock ? "on-clock" : ""} ${completed ? "completed" : ""}`} key={`${teamId}-${index}`}><span className="leader-rank">#{index + 1}</span><div className="leader-team"><b>{team.name}</b><span>{Object.keys(league.sleeperDraftOrder ?? {}).length ? `Sleeper ${league.sleeperDraftOrderType ?? "linear"} draft order` : team.isPlayoffTeam ? "Playoff team · tiebreaker order" : `Max PF ${team.maxPF || "not entered"}`}</span></div><strong>{completed ? "PICK MADE" : onClock ? "ON THE CLOCK" : "UP NEXT"}</strong></div>;
    })}{!roundPickOrder.length && <p className="table-note">No owned picks found for this season and round.</p>}</div></section>
  </div>;
}

function TradesView({ league, teams, trades, myTeam, email, commissioner, run }: { league: League; teams: Team[]; trades: Trade[]; myTeam: Team | null; email: string; commissioner: boolean; run: (action: () => Promise<void>, success?: string) => Promise<void> }) {
  const [targetId, setTargetId] = useState("");
  const [givePlayers, setGivePlayers] = useState<string[]>([]);
  const [receivePlayers, setReceivePlayers] = useState<string[]>([]);
  const [givePicks, setGivePicks] = useState<DraftPick[]>([]);
  const [receivePicks, setReceivePicks] = useState<DraftPick[]>([]);
  const target = teams.find((team) => team.id === targetId);
  const visibleTrades = trades.filter((trade) => trade.status !== "declined");
  const tradeBlockPlayers = teams.flatMap((team) =>
    team.players
      .filter((player) => player.status !== "cut" && player.onTradeBlock)
      .map((player) => ({ team, player })),
  ).sort((a, b) => a.player.name.localeCompare(b.player.name) || a.team.name.localeCompare(b.team.name));
  const tradeCapImpact = myTeam && target ? tradeCapProjection(league, myTeam, target, givePlayers, receivePlayers) : [];
  const submit = () => void run(async () => {
    if (!db || !myTeam || !target) throw new Error("Choose a team to trade with.");
    const database = db;
    if (!givePlayers.length && !receivePlayers.length && !givePicks.length && !receivePicks.length) throw new Error("Select at least one player or draft pick.");
    const givePickIndexes = givePicks.map((pick) => myTeam.picks.findIndex((current) => samePick(current, pick)));
    const receivePickIndexes = receivePicks.map((pick) => target.picks.findIndex((current) => samePick(current, pick)));
    if (givePickIndexes.includes(-1) || receivePickIndexes.includes(-1)) throw new Error("A selected pick no longer exists.");
    const tradeRef = doc(collection(database, "leagues", league.id, "trades"));
    await runTransaction(database, async (transaction) => {
      const [fromSnap, toSnap, leagueSnap] = await Promise.all([
        transaction.get(doc(database, "leagues", league.id, "teams", myTeam.id)),
        transaction.get(doc(database, "leagues", league.id, "teams", target.id)),
        transaction.get(doc(database, "leagues", league.id)),
      ]);
      if (!fromSnap.exists() || !toSnap.exists() || !leagueSnap.exists() || leagueSnap.data().season !== league.season) throw new Error("League or team data changed. Refresh and retry.");
      const from = { id: fromSnap.id, ...fromSnap.data() } as Team;
      const to = { id: toSnap.id, ...toSnap.data() } as Team;
      if (!tradeAssetsAvailable(from, givePlayers, givePickIndexes, givePicks) || !tradeAssetsAvailable(to, receivePlayers, receivePickIndexes, receivePicks)) throw new Error("One or more selected assets changed. Review the offer and try again.");
      transaction.set(tradeRef, {
        proposerTeamId: from.id, targetTeamId: to.id, proposerEmail: email,
        targetEmail: emailKey(to.ownerEmail), givePlayerIds: givePlayers, receivePlayerIds: receivePlayers,
        givePickIndexes, receivePickIndexes,
        givePlayerDetails: tradePlayerDetails(from.players.filter((player) => givePlayers.includes(player.id))),
        receivePlayerDetails: tradePlayerDetails(to.players.filter((player) => receivePlayers.includes(player.id))),
        givePicks, receivePicks, season: league.season,
        status: "pending", createdAt: Date.now(),
      });
    });
    setGivePlayers([]); setReceivePlayers([]); setGivePicks([]); setReceivePicks([]);
  }, "Trade offer sent.");
  const respond = (trade: Trade, status: "accepted" | "declined") => void run(async () => {
    if (!db) return;
    const database = db;
    if (trade.targetEmail !== email && !commissioner) throw new Error("Only the recipient can respond to this offer.");
    await runTransaction(database, async (transaction) => {
      const ref = doc(database, "leagues", league.id, "trades", trade.id);
      const snapshot = await transaction.get(ref);
      if (!snapshot.exists() || snapshot.data().status !== "pending") throw new Error("This offer is no longer pending.");
      const current = { id: snapshot.id, ...snapshot.data() } as Trade;
      if (status === "accepted") {
        const [fromSnap, toSnap, leagueSnap] = await Promise.all([
          transaction.get(doc(database, "leagues", league.id, "teams", current.proposerTeamId)),
          transaction.get(doc(database, "leagues", league.id, "teams", current.targetTeamId)),
          transaction.get(doc(database, "leagues", league.id)),
        ]);
        if (!leagueSnap.exists() || (current.season !== undefined && current.season !== leagueSnap.data().season)) throw new Error("This offer belongs to a previous season.");
        if (!fromSnap.exists() || !toSnap.exists() || !tradeAvailable(current, { id: fromSnap.id, ...fromSnap.data() } as Team, { id: toSnap.id, ...toSnap.data() } as Team)) throw new Error("An asset is unavailable or a legacy pick cannot be verified. Ask for a new offer.");
      }
      transaction.update(ref, { status });
    });
  }, status === "accepted" ? "Trade accepted. Commissioner must finalize the roster transfer." : "Trade declined.");
  const deleteOffer = (trade: Trade) => {
    if (!window.confirm("Delete this trade offer for everyone?")) return;
    void run(async () => {
      if (!db || trade.proposerEmail !== email) throw new Error("Only the proposer can delete this offer.");
      await deleteDoc(doc(db, "leagues", league.id, "trades", trade.id));
    }, "Trade offer deleted.");
  };
  const finalize = (trade: Trade) => void run(async () => {
    if (!db || !commissioner) throw new Error("Only the commissioner can finalize a trade.");
    const database = db;
    if (trade.status !== "accepted") throw new Error("Both teams must accept before finalizing.");
    const from = teams.find((team) => team.id === trade.proposerTeamId);
    const to = teams.find((team) => team.id === trade.targetTeamId);
    if (!from || !to) throw new Error("One of the teams no longer exists.");
    await runTransaction(database, async (transaction) => {
      const fromRef = doc(database, "leagues", league.id, "teams", from.id);
      const toRef = doc(database, "leagues", league.id, "teams", to.id);
      const tradeRef = doc(database, "leagues", league.id, "trades", trade.id);
      const [fromSnap, toSnap, tradeSnap] = await Promise.all([transaction.get(fromRef), transaction.get(toRef), transaction.get(tradeRef)]);
      if (!fromSnap.exists() || !toSnap.exists() || !tradeSnap.exists() || tradeSnap.data().status !== "accepted") throw new Error("Trade has changed; refresh and try again.");
      const a = { id: fromSnap.id, ...fromSnap.data() } as Team;
      const b = { id: toSnap.id, ...toSnap.data() } as Team;
      const currentTrade = { id: tradeSnap.id, ...tradeSnap.data() } as Trade;
      if (!tradeAvailable(currentTrade, a, b)) throw new Error("An asset is unavailable or a legacy pick cannot be verified. Ask for a new offer.");
      const movedA = a.players.filter((player) => currentTrade.givePlayerIds.includes(player.id)).map((player) => ({ ...player, onTradeBlock: false }));
      const movedB = b.players.filter((player) => currentTrade.receivePlayerIds.includes(player.id)).map((player) => ({ ...player, onTradeBlock: false }));
      if (movedA.length !== currentTrade.givePlayerIds.length || movedB.length !== currentTrade.receivePlayerIds.length) throw new Error("One or more players are no longer available.");
      const nextA: Team = { ...a, players: [...a.players.filter((player) => !currentTrade.givePlayerIds.includes(player.id)), ...movedB] };
      const nextB: Team = { ...b, players: [...b.players.filter((player) => !currentTrade.receivePlayerIds.includes(player.id)), ...movedA] };
      const movedPicksA = currentTrade.givePicks ?? [];
      const movedPicksB = currentTrade.receivePicks ?? [];
      if (movedPicksA.some((pick) => !pick || pick.ownerTeamId !== a.id) || movedPicksB.some((pick) => !pick || pick.ownerTeamId !== b.id)) throw new Error("A draft pick in this trade has changed owners.");
      nextA.picks = [
        ...a.picks.filter((pick) => !movedPicksA.some((item) => samePick(item, pick))),
        ...movedPicksB.map((pick) => ({ ...pick, ownerTeamId: a.id })),
      ];
      nextB.picks = [
        ...b.picks.filter((pick) => !movedPicksB.some((item) => samePick(item, pick))),
        ...movedPicksA.map((pick) => ({ ...pick, ownerTeamId: b.id })),
      ];
      for (const team of [nextA, nextB]) {
        if (activeRosterCount(team) > league.rosterLimit) throw new Error(`${team.name} would exceed the active roster limit.`);
        if (capUsed(team, league.season) > league.salaryCap) throw new Error(`${team.name} would exceed the salary cap.`);
        if (team.players.filter((player) => player.status === "IR").length > league.irLimit) throw new Error(`${team.name} would exceed the IR limit.`);
        if (team.players.filter((player) => player.status === "Taxi").length > league.taxiLimit || team.players.some((player) => player.status === "Taxi" && !player.rookie)) throw new Error(`${team.name} would exceed the rookie-only Taxi limit.`);
      }
      transaction.update(fromRef, { players: nextA.players, picks: nextA.picks });
      transaction.update(toRef, { players: nextB.players, picks: nextB.picks });
      transaction.update(tradeRef, { status: "completed" });
    });
  }, "Trade finalized. Both rosters and pick ledgers were updated.");
  return <div className="view-stack"><section className="panel"><div className="panel-heading"><div><p className="eyebrow">LEAGUE-WIDE</p><h3>Trade block</h3></div><span className="count-pill">{tradeBlockPlayers.length} players</span></div>{tradeBlockPlayers.length ? <div className="trade-block-list">{tradeBlockPlayers.map(({ team, player }) => <div className="trade-block-player" key={`${team.id}-${player.id}`}><div className="trade-block-player-name"><span className={`position-chip ${player.position}`}>{player.position}</span><div><b>{player.name}</b><small>{team.name} · {player.nflTeam || "NFL team not set"}</small></div></div><div className="trade-block-details"><span>{money(player.salary)} / yr</span><span>{player.yearsRemaining} {player.yearsRemaining === 1 ? "year" : "years"} left</span><span>{player.status === "IR" ? "IR" : player.status === "Taxi" ? "Taxi" : "Active"}</span></div></div>)}</div> : <EmptyState title="No players on the trade block" text="Owners can add rostered players from their team page." />}</section><section className="panel"><div className="panel-heading"><div><p className="eyebrow">TRADE CENTER</p><h3>Build a deal</h3></div><ArrowLeftRight size={19} className="muted-icon" /></div>{myTeam ? <div className="trade-builder"><label>Trade with<select value={targetId} onChange={(e) => { setTargetId(e.target.value); setGivePlayers([]); setReceivePlayers([]); setGivePicks([]); setReceivePicks([]); }}><option value="">Select a team</option>{teams.filter((team) => team.id !== myTeam.id).map((team) => <option value={team.id} key={team.id}>{team.name}</option>)}</select></label>{target && <div className="trade-columns"><TradeAssets label={`You send · ${myTeam.name}`} team={myTeam} selectedPlayers={givePlayers} setSelectedPlayers={setGivePlayers} selectedPicks={givePicks} setSelectedPicks={setGivePicks} /><TradeAssets label={`${target.name} sends`} team={target} selectedPlayers={receivePlayers} setSelectedPlayers={setReceivePlayers} selectedPicks={receivePicks} setSelectedPicks={setReceivePicks} /></div>}
      {target && <div className="trade-cap-panel"><h4>Projected cap impact</h4>{givePlayers.length || receivePlayers.length ? <div className="table-wrap"><table><thead><tr><th>Season</th><th>Your space</th><th>Change</th><th>{target.name} space</th><th>Change</th></tr></thead><tbody>{tradeCapImpact.map(({ season, fromBefore, fromSpace, fromChange, toBefore, toSpace, toChange }) => <tr key={season}><td>{season}{season === league.season ? " · current" : ""}</td><td>{money(fromBefore)} → <span className={fromSpace < 0 ? "cap-space-negative" : undefined}>{money(fromSpace)}</span></td><td className={fromChange >= 0 ? "cap-space-positive" : "cap-space-negative"}>{capChangeText(fromChange)}</td><td>{money(toBefore)} → <span className={toSpace < 0 ? "cap-space-negative" : undefined}>{money(toSpace)}</span></td><td className={toChange >= 0 ? "cap-space-positive" : "cap-space-negative"}>{capChangeText(toChange)}</td></tr>)}</tbody></table></div> : <p className="table-note">Draft picks do not affect salary cap. Select players to preview current and future cap space.</p>}<p className="table-note">Future estimates assume no other moves or contract changes. Dead money stays with its current team; only current-season cap is checked when finalized.</p></div>}
      <button className="primary" disabled={!target} onClick={submit}>Send trade proposal <ArrowLeftRight size={16} /></button><p className="table-note">Both teams must accept. The commissioner finalizes accepted trades, after checking roster, slot, and cap limits.</p></div> : <EmptyState title="No team linked" text="Ask the commissioner to add your email to a team." />}</section>
    <section className="panel"><div className="panel-heading"><div><p className="eyebrow">TRADE ACTIVITY</p><h3>Open offers & trade history</h3></div><span className="count-pill">{visibleTrades.filter((trade) => trade.status === "pending").length} open</span></div>{visibleTrades.length ? <div className="trade-list">{visibleTrades.sort((a, b) => b.createdAt - a.createdAt).map((trade) => {
      const proposer = teams.find((team) => team.id === trade.proposerTeamId);
      const receiver = teams.find((team) => team.id === trade.targetTeamId);
      const available = tradeAvailable(trade, proposer, receiver);
      return <details className="trade-offer" key={trade.id}><summary><span><b>{proposer?.name ?? "Unknown team"} ↔ {receiver?.name ?? "Unknown team"}</b><small>{trade.givePlayerIds.length + trade.givePickIndexes.length} assets for {trade.receivePlayerIds.length + trade.receivePickIndexes.length} assets · {new Date(trade.createdAt).toLocaleDateString()}</small></span><span className={`trade-status ${trade.status}`}>{trade.status}</span><ChevronDown size={16} /></summary>
        <TradeOfferDetails trade={trade} teams={teams} league={league} proposer={proposer} receiver={receiver} available={available} />
        <div className="trade-offer-actions">
          {trade.status === "pending" && (trade.targetEmail === email || commissioner) && <><button className="primary small-button" disabled={!available} onClick={() => respond(trade, "accepted")}>Accept</button><button className="quiet-button" onClick={() => respond(trade, "declined")}>Decline</button></>}
          {trade.status === "accepted" && commissioner && <button className="primary small-button" disabled={!available} onClick={() => finalize(trade)}>Finalize</button>}
          {trade.proposerEmail === email && <button className="danger-outline" onClick={() => deleteOffer(trade)}>Delete offer</button>}
        </div>
      </details>;
    })}</div> : <EmptyState title="No trades yet" text="Trade offers will appear here." />}</section></div>;
}

function TradeOfferDetails({ trade, teams, league, proposer, receiver, available }: { trade: Trade; teams: Team[]; league: League; proposer?: Team; receiver?: Team; available: boolean }) {
  const side = (label: string, ids: string[], details: Trade["givePlayerDetails"], indexes: number[], picks: Trade["givePicks"]) => <div className="trade-offer-side"><h4>{label} sends</h4>
    {!ids.length && !indexes.length && <span>No assets</span>}
    {ids.map((id) => {
      const saved = details?.find((player) => player.id === id);
      const current = teams.flatMap((team) => team.players).find((player) => player.id === id);
      const player = saved ?? current;
      const contractChanged = !!saved && !!current && (saved.salary !== current.salary || saved.yearsRemaining !== current.yearsRemaining || saved.contractEndSeason !== current.contractEndSeason);
      return <div key={id}><b>{player?.name ?? `Unavailable player (${id})`}</b>{player && <small>{player.position} · {money(player.salary)} / yr · {player.yearsRemaining} years left{saved ? " at offer" : " (current record)"}</small>}{contractChanged && current && <small>Current contract: {money(current.salary)} / yr · {current.yearsRemaining} years left · ends {current.contractEndSeason}</small>}</div>;
    })}
    {indexes.map((index, i) => {
      const pick = picks?.[i];
      return <div key={`${index}-${i}`}><b>{pick ? `${pick.season} Round ${pick.round}` : `Legacy pick at index ${index} (identity unavailable)`}</b>{pick && <small>Originally {teams.find((team) => team.id === pick.originalTeamId)?.name ?? pick.originalTeamId}</small>}</div>;
    })}
  </div>;
  const projection = available && proposer && receiver && (trade.status === "pending" || trade.status === "accepted")
    ? tradeCapProjection(league, proposer, receiver, trade.givePlayerIds, trade.receivePlayerIds) : [];
  return <div className="trade-offer-details">
    <div className="trade-columns">{side(proposer?.name ?? "Proposing team", trade.givePlayerIds, trade.givePlayerDetails, trade.givePickIndexes, trade.givePicks)}{side(receiver?.name ?? "Receiving team", trade.receivePlayerIds, trade.receivePlayerDetails, trade.receivePickIndexes, trade.receivePicks)}</div>
    {!available && (trade.status === "pending" || trade.status === "accepted") && <p className="table-note">One or more assets are no longer available, or this older offer contains picks whose identity cannot be verified. Ask for a new offer.</p>}
    {projection.length > 0 && <div className="trade-cap-panel"><h4>Projected cap impact</h4><div className="table-wrap"><table><thead><tr><th>Season</th><th>{proposer?.name} space</th><th>Change</th><th>{receiver?.name} space</th><th>Change</th></tr></thead><tbody>{projection.map(({ season, fromBefore, fromSpace, fromChange, toBefore, toSpace, toChange }) => <tr key={season}><td>{season}</td><td>{money(fromBefore)} → <span className={fromSpace < 0 ? "cap-space-negative" : undefined}>{money(fromSpace)}</span></td><td className={fromChange < 0 ? "cap-space-negative" : "cap-space-positive"}>{capChangeText(fromChange)}</td><td>{money(toBefore)} → <span className={toSpace < 0 ? "cap-space-negative" : undefined}>{money(toSpace)}</span></td><td className={toChange < 0 ? "cap-space-negative" : "cap-space-positive"}>{capChangeText(toChange)}</td></tr>)}</tbody></table></div><p className="table-note">Estimates use current rosters and contracts; draft picks do not affect the cap. Dead money stays with its current team.</p></div>}
  </div>;
}

function TradeAssets({ label, team, selectedPlayers, setSelectedPlayers, selectedPicks, setSelectedPicks }: { label: string; team: Team; selectedPlayers: string[]; setSelectedPlayers: (value: string[]) => void; selectedPicks: DraftPick[]; setSelectedPicks: (value: DraftPick[]) => void }) {
  const [showPicks, setShowPicks] = useState(false);
  const picks = team.picks.map((pick, index) => ({ pick, index })).filter(({ pick }) => pick.ownerTeamId === team.id);
  return <div className="asset-list"><h4>{label}</h4>{team.players.filter((player) => player.status !== "cut").map((player) => <label className="asset-option" key={player.id}><input type="checkbox" checked={selectedPlayers.includes(player.id)} onChange={() => setSelectedPlayers(selectedPlayers.includes(player.id) ? selectedPlayers.filter((id) => id !== player.id) : [...selectedPlayers, player.id])} /><span>{player.name}<small>{player.position} · {money(player.salary)} · {player.yearsRemaining}y</small></span></label>)}<button className="text-button" onClick={() => setShowPicks(!showPicks)}><Award size={14} /> {showPicks ? "Hide draft picks" : "Add draft picks"}</button>{showPicks && picks.map(({ pick, index }) => <label className="asset-option" key={`${pick.season}-${pick.round}-${index}`}><input type="checkbox" checked={selectedPicks.some((item) => samePick(item, pick))} onChange={() => setSelectedPicks(selectedPicks.some((item) => samePick(item, pick)) ? selectedPicks.filter((item) => !samePick(item, pick)) : [...selectedPicks, pick])} /><span>{pick.season} Round {pick.round}<small>Originally {pick.originalTeamId}</small></span></label>)}</div>;
}

function Commissioner({ league, teams, user, isCommissioner, visible, run, setNotice, setError }: { league: League; teams: Team[]; user: User; isCommissioner: boolean; visible: boolean; run: (action: () => Promise<void>, success?: string) => Promise<void>; setNotice: (notice: string) => void; setError: Dispatch<SetStateAction<string>> }) {
  const database = db;
  if (!database) return <EmptyState title="Firebase is not available" text="Reconnect the Firebase project and reload the app." />;
  const [sleeperId, setSleeperId] = useState(league.sleeperLeagueId);
  const [teamName, setTeamName] = useState("");
  const [ownerEmail, setOwnerEmail] = useState("");
  const [sleeperUsername, setSleeperUsername] = useState("");
  const [selectedRosterId, setSelectedRosterId] = useState("");
  const [syncing, setSyncing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [draftSyncing, setDraftSyncing] = useState(false);
  const [csvFileName, setCsvFileName] = useState("");
  const [csvRows, setCsvRows] = useState<ContractCsvRow[]>([]);
  const [sleeperPlayers, setSleeperPlayers] = useState<SleeperMatchRecord[]>([]);
  const [teamOverrides, setTeamOverrides] = useState<Record<string, string>>({});
  const [playerOverrides, setPlayerOverrides] = useState<Record<number, string>>({});
  const [playerSearch, setPlayerSearch] = useState<Record<number, string>>({});
  const [csvBusy, setCsvBusy] = useState(false);
  const [autoSyncLastCheckedAt, setAutoSyncLastCheckedAt] = useState<number | null>(null);
  const autoSyncInProgress = useRef(false);
  const poolRefreshInProgress = useRef(false);
  const autoPoolRefreshSeason = useRef<string | null>(null);
  const lastRosterSnapshot = useRef<string | null>(null);
  const lastTradedPicksSnapshot = useRef<string | null>(null);
  const lastLeagueSettingsSnapshot = useRef<string | null>(null);
  const syncRostersRef = useRef<(targetSleeperId: string, notify: boolean) => Promise<void>>(async () => {});
  const syncDraftPicksRef = useRef<(targetSleeperId: string) => Promise<boolean>>(async () => false);
  useEffect(() => setSleeperId(league.sleeperLeagueId), [league.sleeperLeagueId]);
  const sleeperTeamLinks = teams.map((team) =>
    `${team.id}:${team.sleeperUserId ?? ""}:${emailKey(team.sleeperUsername ?? "")}`,
  ).join("|");
  const selectedRoster = teams.find((team) => team.id === selectedRosterId);
  const csvTeamNames = useMemo(() => [...new Set(csvRows.map((row) => row.teamName))], [csvRows]);
  const importPreview = useMemo(() => {
    const teamByName = new Map(teams.map((team) => [normalizeTeamName(team.name), team.id]));
    return csvRows.map((row) => {
      const teamId = teamOverrides[normalizeTeamName(row.teamName)] ?? teamByName.get(normalizeTeamName(row.teamName));
      const candidates = findSleeperMatches(row, sleeperPlayers);
      const playerId = playerOverrides[row.rowNumber] ?? (candidates.length === 1 ? candidates[0].id : "");
      const player = sleeperPlayers.find((candidate) => candidate.id === playerId);
      return { row, teamId, candidates, player };
    });
  }, [csvRows, sleeperPlayers, teams, teamOverrides, playerOverrides]);
  const unresolvedTeamNames = csvTeamNames.filter((name) =>
    !teamOverrides[normalizeTeamName(name)] && !teams.some((team) => normalizeTeamName(team.name) === normalizeTeamName(name)),
  );
  const unresolvedPlayers = importPreview.filter((item) => !item.player);
  const duplicateImports = new Set<string>();
  const importKeys = new Set<string>();
  for (const item of importPreview) {
    if (!item.teamId || !item.player) continue;
    const key = `${item.teamId}:${item.player.id}`;
    if (importKeys.has(key)) duplicateImports.add(key);
    importKeys.add(key);
  }
  const currentProjectedPlacement = new Map(
    fallbackRookieDraftOrder(teams).map((team, index) => [team.id, index + 1] as const),
  );
  const sleeperPickNumber = (pick: DraftPick) => {
    if (pick.season === league.season + 1) {
      const placement = currentProjectedPlacement.get(pick.originalTeamId);
      return placement === undefined ? null : (pick.round - 1) * teams.length + placement;
    }
    if (pick.season !== league.season) return null;
    const draftSlot = league.sleeperDraftOrder?.[pick.originalTeamId];
    if (draftSlot === undefined) return null;
    const roundSlot = league.sleeperDraftOrderType === "snake" && pick.round % 2 === 0
      ? teams.length - draftSlot + 1
      : draftSlot;
    return (pick.round - 1) * teams.length + roundSlot;
  };
  const allPicks = useMemo(() => {
    const seen = new Set<string>();
    const pickSeasons = new Set([league.season, league.season + 1, league.season + 2]);
    return teams.flatMap((team) => team.picks).filter((pick) => {
      const key = `${pick.season}:${pick.round}:${pick.originalTeamId}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return pickSeasons.has(pick.season);
    }).sort((a, b) => a.season - b.season || a.round - b.round ||
      (sleeperPickNumber(a) ?? Number.MAX_SAFE_INTEGER) -
        (sleeperPickNumber(b) ?? Number.MAX_SAFE_INTEGER) ||
      a.originalTeamId.localeCompare(b.originalTeamId));
  }, [teams, league.season, league.sleeperDraftOrder, league.sleeperDraftOrderType]);
  const saveSettings = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    void run(async () => {
      const nextSeason = Number(data.get("season"));
      const nextSleeperLeagueId = sleeperId.trim();
      await updateDoc(doc(database, "leagues", league.id), {
        name: String(data.get("name")), season: nextSeason, salaryCap: Number(data.get("salaryCap")),
        rosterLimit: Number(data.get("rosterLimit")), irLimit: Number(data.get("irLimit")), taxiLimit: Number(data.get("taxiLimit")),
        bidIncrement: Number(data.get("bidIncrement")), matchMinutes: Number(data.get("matchMinutes")),
        contractLockAt: String(data.get("contractLockAt")), freeAgentDraftAt: String(data.get("freeAgentDraftAt")),
        rookieDraftAt: String(data.get("rookieDraftAt")), sleeperLeagueId: nextSleeperLeagueId,
        ...(nextSleeperLeagueId !== league.sleeperLeagueId || nextSeason !== league.season ? { sleeperDraftOrder: {} } : {}),
      });
    }, "League settings saved.");
  };
  const loadContractCsv = async (file: File) => {
    const rows = parseContractCsv(await file.text());
    setCsvFileName(file.name);
    setCsvRows(rows);
    setSleeperPlayers([]);
    setTeamOverrides({});
    setPlayerOverrides({});
    setPlayerSearch({});
  };
  const matchCsvToSleeper = async () => {
    setCsvBusy(true);
    try {
      if (!csvRows.length) throw new Error("Choose and load a contract CSV first.");
      const response = await fetch("https://api.sleeper.app/v1/players/nfl");
      if (!response.ok) throw new Error(`Sleeper player request failed (${response.status}).`);
      const source = await response.json() as Record<string, SleeperPlayerData>;
      const records = Object.entries(source).flatMap(([id, player]) => {
        const position = player.position === "DEF" ? "DEF" : player.position;
        const name = sleeperPlayerName(player);
        if (!name || !positions.includes(position as typeof positions[number])) return [];
        return [{
          id,
          name,
          position: position as SleeperMatchRecord["position"],
          nflTeam: player.team ?? "",
          rookie: player.years_exp === 0,
        }];
      });
      setSleeperPlayers(records);
      setPlayerOverrides({});
      setPlayerSearch({});
      setNotice(`Loaded ${records.length.toLocaleString()} Sleeper player records for matching.`);
    } finally {
      setCsvBusy(false);
    }
  };
  const importContracts = async () => {
    if (!isCommissioner) throw new Error("Only the commissioner can import contracts.");
    if (!csvRows.length || !sleeperPlayers.length) throw new Error("Load a CSV and match it to Sleeper before importing.");
    if (unresolvedTeamNames.length || unresolvedPlayers.length || duplicateImports.size) {
      throw new Error("Resolve every team and player match, and remove duplicate team/player rows, before importing.");
    }
    await runTransaction(database, async (transaction) => {
      const teamRefs = teams.map((team) => doc(database, "leagues", league.id, "teams", team.id));
      const teamRefById = new Map(teamRefs.map((ref) => [ref.id, ref]));
      const snapshots = await Promise.all(teamRefs.map((ref) => transaction.get(ref)));
      const liveTeams = new Map(snapshots.filter((snapshot) => snapshot.exists()).map((snapshot) => [snapshot.id, { id: snapshot.id, ...snapshot.data() } as Team]));
      if (liveTeams.size !== teams.length) throw new Error("A team was removed while this CSV was being prepared. Reload and retry.");

      for (const currentTeam of liveTeams.values()) {
        const rows = importPreview.filter((item) => item.teamId === currentTeam.id);
        if (!rows.length) continue;
        let players = [...currentTeam.players];
        let deadContracts = [...currentTeam.deadContracts];
        for (const { row, player: sleeperPlayer } of rows) {
          if (!sleeperPlayer) throw new Error(`No Sleeper match selected for ${row.playerName}.`);
          const previousPlayer = players.find((player) => player.id === sleeperPlayer.id);
          const previousDead = deadContracts.find((contract) => contract.playerId === sleeperPlayer.id);
          const yearsRemaining = row.years;
          const contractEndSeason = league.season + yearsRemaining - 1;
          const shared = {
            id: sleeperPlayer.id,
            name: sleeperPlayer.name,
            position: sleeperPlayer.position,
            nflTeam: sleeperPlayer.nflTeam,
            salary: row.salary,
            yearsRemaining,
            contractEndSeason,
            acquisition: previousPlayer?.acquisition ?? previousDead?.acquisition ?? "sleeper" as const,
            rookie: previousPlayer?.rookie ?? previousDead?.rookie ?? sleeperPlayer.rookie,
            tagEligible: previousPlayer?.tagEligible ?? previousDead?.tagEligible ?? true,
            tagged: previousPlayer?.tagged ?? previousDead?.tagged ?? false,
            waiverTagged: row.waiverTag,
            onTradeBlock: previousPlayer?.onTradeBlock ?? false,
          };
          players = players.filter((player) => player.id !== sleeperPlayer.id);
          deadContracts = deadContracts.filter((contract) => contract.playerId !== sleeperPlayer.id);
          if (row.status === "roster") {
            players.push({ ...shared, status: previousPlayer?.status && previousPlayer.status !== "cut" ? previousPlayer.status : "active" });
          } else {
            deadContracts.push({
              playerId: shared.id,
              playerName: shared.name,
              position: shared.position,
              nflTeam: shared.nflTeam,
              salary: shared.salary,
              endSeason: shared.contractEndSeason,
              yearsRemaining: shared.yearsRemaining,
              acquisition: shared.acquisition,
              rookie: shared.rookie,
              tagEligible: shared.tagEligible,
              tagged: shared.tagged,
              waiverTagged: shared.waiverTagged,
            });
          }
        }
        const teamRef = teamRefById.get(currentTeam.id);
        if (!teamRef) throw new Error(`Could not locate the Firestore reference for ${currentTeam.name}.`);
        transaction.update(teamRef, { players, deadContracts });
      }
    });
    const rosteredPlayerIds = importPreview.flatMap((item) =>
      item.row.status === "roster" && item.player ? [item.player.id] : [],
    );
    for (let i = 0; i < rosteredPlayerIds.length; i += 450) {
      const batch = writeBatch(database);
      rosteredPlayerIds.slice(i, i + 450).forEach((playerId) => {
        batch.delete(doc(database, "leagues", league.id, "pool", playerId));
      });
      await batch.commit();
    }
    setNotice(`Imported ${csvRows.length.toLocaleString()} CSV contracts across ${csvTeamNames.length} teams.`);
  };
  const playerOptionsFor = (row: ContractCsvRow) => {
    const query = normalizePlayerName(playerSearch[row.rowNumber] ?? row.playerName);
    return sleeperPlayers
      .filter((player) => !row.position || player.position === row.position)
      .filter((player) => !query || normalizePlayerName(player.name).includes(query) || query.includes(normalizePlayerName(player.name)))
      .slice(0, 40);
  };
  const addTeam = () => void run(async () => {
    if (!teamName.trim() || !ownerEmail.trim()) throw new Error("Enter a team name and owner email.");
    const normalizedEmail = emailKey(ownerEmail);
    const teamId = idOf(`${teamName}-${normalizedEmail.split("@")[0]}`);
    const team: Team = { id: teamId, name: teamName.trim(), ownerEmail: normalizedEmail, sleeperUsername: sleeperUsername.trim(), players: [], deadContracts: [], picks: [], maxPF: 0, isPlayoffTeam: false };
    const memberRef = doc(database, "leagues", league.id, "members", normalizedEmail);
    const existingMember = await getDoc(memberRef);
    const role = existingMember.exists() && existingMember.data().role === "commissioner" ? "commissioner" : "owner";
    const batch = writeBatch(database);
    batch.set(doc(database, "leagues", league.id, "teams", teamId), team);
    batch.set(memberRef, { email: normalizedEmail, role });
    await batch.commit();
    setTeamName(""); setOwnerEmail(""); setSleeperUsername("");
  }, "Team created and manager invited. The manager must register with this email.");
  const removeTeam = (team: Team) => {
    if (!window.confirm(`Remove ${team.name} and its manager from the league?`)) return;
    void run(async () => {
      await deleteDoc(doc(database, "leagues", league.id, "teams", team.id));
      await deleteDoc(doc(database, "leagues", league.id, "members", emailKey(team.ownerEmail)));
    }, "Team removed.");
  };
  const updateTeam = (team: Team, values: Partial<Team>) => void run(async () => {
    await updateDoc(doc(database, "leagues", league.id, "teams", team.id), values);
  }, "Team details updated.");
  const refreshPool = async (targetSeason = league.season) => {
    if (!sleeperId.trim()) throw new Error("Set a Sleeper league ID first.");
    if (poolRefreshInProgress.current) throw new Error("A player pool refresh is already running.");
    poolRefreshInProgress.current = true;
    setSyncing(true);
    try {
      const projectionSeason = String(targetSeason);
      const projectionSeasonType = "regular";
      const [response, seasonProjectionResponse] = await Promise.all([
        fetch("https://api.sleeper.app/v1/players/nfl"),
        fetch(`https://api.sleeper.app/v1/projections/nfl/${projectionSeasonType}/${projectionSeason}`),
      ]);
      if (!response.ok) throw new Error(`Sleeper player request failed (${response.status}).`);
      if (!seasonProjectionResponse.ok) throw new Error(`Sleeper ${projectionSeason} ADP request failed (${seasonProjectionResponse.status}).`);
      const [source, seasonProjections] = await Promise.all([
        response.json() as Promise<Record<string, SleeperPlayerData>>,
        seasonProjectionResponse.json() as Promise<Record<string, SleeperProjectionData>>,
      ]);
      const weeklyProjections = await Promise.all(Array.from({ length: 18 }, async (_, index) => {
        const week = index + 1;
        const projectionResponse = await fetch(`https://api.sleeper.app/v1/projections/nfl/${projectionSeasonType}/${projectionSeason}/${week}`);
        if (!projectionResponse.ok) throw new Error(`Sleeper ${projectionSeason} Week ${week} projection request failed (${projectionResponse.status}).`);
        return await projectionResponse.json() as Record<string, SleeperProjectionData>;
      }));
      const seasonTotals = new Map<string, Partial<Pick<PoolPlayer, "projectedSeasonPointsPpr">>>();
      const pointFields = [["pts_ppr", "projectedSeasonPointsPpr"]] as const;
      for (const projections of weeklyProjections) {
        for (const [id, projection] of Object.entries(projections)) {
          for (const [sourceKey, totalKey] of pointFields) {
            const points = validSleeperNumber(projection[sourceKey]);
            if (points === undefined) continue;
            const total = seasonTotals.get(id) ?? {};
            total[totalKey] = (total[totalKey] ?? 0) + points;
            seasonTotals.set(id, total);
          }
        }
      }
      const players = Object.entries(source).flatMap(([id, player]) => {
        const pos = player.position === "DEF" ? "DEF" : player.position;
        const name = sleeperPlayerName(player);
        const rookie = player.years_exp === 0;
        if (!positions.includes(pos as typeof positions[number]) || player.status === "Inactive" || !name) return [];
        const searchRank = validSleeperNumber(player.search_rank) ?? 99999;
        if (searchRank > 5000 && !rookie && pos !== "DEF") return [];
        const seasonAdp = validSleeperNumber(seasonProjections[id]?.adp_ppr);
        const adp = seasonAdp !== undefined && seasonAdp > 0 && seasonAdp < 999 ? seasonAdp : 99999;
        const total = seasonTotals.get(id);
        return [{
          id, name, position: pos as PoolPlayer["position"], nflTeam: player.team ?? "", adp, searchRank, rookie,
          ...total,
        }];
      }).sort((a, b) => a.adp - b.adp);
      const rankedPlayers = players.filter((player) => player.searchRank <= 5000).slice(0, 2000);
      const rankedIds = new Set(rankedPlayers.map((player) => player.id));
      const selectedPlayers = [...rankedPlayers, ...players.filter((player) => (player.rookie || player.position === "DEF") && !rankedIds.has(player.id))];
      const rosteredIds = new Set(teams.flatMap((team) => team.players.map((player) => player.id)));
      const availablePlayers = selectedPlayers.filter((player) => !rosteredIds.has(player.id));
      const ref = collection(database, "leagues", league.id, "pool");
      const existing = await getDocs(ref);
      const byId = new Map(existing.docs.map((item) => [item.id, item.data() as Partial<PoolPlayer>]));
      const refreshed = availablePlayers.map((player) => {
        const previous = byId.get(player.id);
        return {
          ...player,
          ...(previous?.matchTeamId ? { matchTeamId: previous.matchTeamId } : {}),
          ...(previous?.tagEligibleTeamId
            ? { tagEligibleTeamId: previous.tagEligibleTeamId }
            : previous?.matchTeamId
              ? { tagEligibleTeamId: previous.matchTeamId }
              : {}),
        };
      });
      for (let i = 0; i < refreshed.length; i += 450) {
        const batch = writeBatch(database);
        refreshed.slice(i, i + 450).forEach((player) => batch.set(doc(database, "leagues", league.id, "pool", player.id), player));
        await batch.commit();
      }
      const availableIds = new Set(refreshed.map((player) => player.id));
      const stale = existing.docs.filter((item) => !availableIds.has(item.id));
      for (let i = 0; i < stale.length; i += 450) {
        const batch = writeBatch(database);
        stale.slice(i, i + 450).forEach((item) => batch.delete(item.ref));
        await batch.commit();
      }
      await updateDoc(doc(database, "leagues", league.id), {
        sleeperLeagueId: sleeperId,
        sleeperProjectionSeason: projectionSeason,
        sleeperProjectionDataVersion: sleeperPoolDataVersion,
        sleeperProjectionPointsAvailable: seasonTotals.size > 0,
        sleeperProjectionSeasonType: projectionSeasonType,
      });
      setNotice(`Imported ${refreshed.length.toLocaleString()} players and ${projectionSeason} season data from Sleeper.`);
    } finally {
      poolRefreshInProgress.current = false;
      setSyncing(false);
    }
  };
  useEffect(() => {
    const seasonKey = `${league.id}:${league.season}`;
    const hasCurrentSeasonData = league.sleeperProjectionSeason === String(league.season) &&
      league.sleeperProjectionDataVersion === sleeperPoolDataVersion;
    if (!sleeperId.trim() || sleeperId.trim() !== league.sleeperLeagueId.trim() ||
      !teams.length || hasCurrentSeasonData ||
      poolRefreshInProgress.current || autoPoolRefreshSeason.current === seasonKey) return;
    autoPoolRefreshSeason.current = seasonKey;
    void run(refreshPool, `Player pool refreshed for season ${league.season}.`);
  }, [league.id, league.season, league.sleeperLeagueId, league.sleeperProjectionSeason, league.sleeperProjectionDataVersion, sleeperId, teams.length]);
  const syncRosters = async (targetSleeperId = sleeperId, notify = true) => {
    const activeSleeperId = targetSleeperId.trim();
    if (!activeSleeperId) throw new Error("Set a Sleeper league ID first.");
    setBusy(true);
    try {
      const [usersResponse, rostersResponse, leagueResponse] = await Promise.all([
        fetch(`https://api.sleeper.app/v1/league/${activeSleeperId}/users`),
        fetch(`https://api.sleeper.app/v1/league/${activeSleeperId}/rosters`),
        fetch(`https://api.sleeper.app/v1/league/${activeSleeperId}`),
      ]);
      if (!usersResponse.ok || !rostersResponse.ok || !leagueResponse.ok) throw new Error("Sleeper roster or league sync failed. Check the league ID and try again.");
      const users = await usersResponse.json() as SleeperLeagueUser[];
      const rosters = await rostersResponse.json() as SleeperLeagueRoster[];
      const sleeperLeague = await leagueResponse.json() as SleeperLeagueData;
      const scoringSettings = sleeperScoringSettings(sleeperLeague.scoring_settings);
      const rosterByTeam = teams.map((team) => {
        const userMatch = findSleeperUser(users, team);
        if (!userMatch) throw new Error(`Link ${team.name} using the manager's Sleeper username, display name, or user ID.`);
        const roster = rosters.find((item) => item.owner_id === userMatch.user_id);
        if (!roster) throw new Error(`Sleeper roster for ${team.name} could not be found.`);
        return { team, userMatch, roster };
      });
      if (new Set(rosterByTeam.map(({ roster }) => roster.roster_id)).size !== teams.length) {
        throw new Error("Multiple league teams are linked to the same Sleeper roster.");
      }

      const existingPlayers = new Map(teams.flatMap((team) => team.players.map((player) => [player.id, player] as const)));
      const rosteredPlayerIds = new Set(rosterByTeam.flatMap(({ roster }) =>
        [...(roster.players ?? []), ...(roster.reserve ?? []), ...(roster.taxi ?? [])],
      ));
      const untrackedPlayerIds = [...rosteredPlayerIds].filter((id) => !existingPlayers.has(id));
      const playerIdsNeedingWaiverLookup = [...rosteredPlayerIds].filter((id) => {
        const player = existingPlayers.get(id);
        return !player || (player.acquisition === "sleeper" && player.salary < 1);
      });
      const source: Record<string, SleeperPlayerData> = untrackedPlayerIds.length ? await fetchSleeperPlayers() : {};
      const waiverBids = new Map<string, number>();
      if (playerIdsNeedingWaiverLookup.length) {
        const transactionPages = await Promise.all(Array.from({ length: 18 }, async (_, index) => {
          const week = index + 1;
          const response = await fetch(`https://api.sleeper.app/v1/league/${activeSleeperId}/transactions/${week}`);
          if (!response.ok) throw new Error(`Sleeper transaction lookup failed for week ${week} (${response.status}).`);
          return await response.json() as SleeperTransaction[];
        }));
        for (const transaction of transactionPages.flat()
          .filter((item) => item.type === "waiver" && item.status === "complete")
          .sort((a, b) => a.created - b.created)) {
          const bid = transaction.settings?.waiver_bid;
          if (typeof bid !== "number" || !Number.isFinite(bid) || !transaction.adds) continue;
          for (const [playerId, rosterId] of Object.entries(transaction.adds)) {
            if (rosterId !== null) waiverBids.set(`${playerId}:${rosterId}`, Math.max(1, bid));
          }
        }
      }

      const batch = writeBatch(database);
      for (const { team, userMatch, roster } of rosterByTeam) {
        const ids = [...new Set([...(roster.players ?? []), ...(roster.reserve ?? []), ...(roster.taxi ?? [])])];
        const sleeperStatus = (id: string, rookie: boolean): PlayerStatus =>
          roster.taxi?.includes(id) && rookie ? "Taxi" : roster.reserve?.includes(id) ? "IR" : "active";
        const players: Player[] = ids.flatMap((id) => {
          const current = existingPlayers.get(id);
          const waiverBid = waiverBids.get(`${id}:${roster.roster_id}`);
          if (current) {
            const updatePlaceholder = current.acquisition === "sleeper" && current.salary < 1;
            return [{
              ...current,
              ...(updatePlaceholder ? { salary: waiverBid ?? 1, acquisition: waiverBid === undefined ? current.acquisition : "waiver" } : {}),
              status: sleeperStatus(id, current.rookie),
            }];
          }
          const sleeperPlayer = source[id];
          const pos = sleeperPlayer?.position === "DEF" ? "DEF" : sleeperPlayer?.position;
          const name = sleeperPlayer ? sleeperPlayerName(sleeperPlayer) : "";
          if (!name || !positions.includes(pos as typeof positions[number])) return [];
          const rookie = sleeperPlayer.years_exp === 0;
          return [{ id, name, position: pos as Player["position"], nflTeam: sleeperPlayer.team ?? "", salary: waiverBid ?? 1, yearsRemaining: 1, contractEndSeason: league.season, status: sleeperStatus(id, rookie), acquisition: waiverBid === undefined ? "sleeper" : "waiver", rookie, tagEligible: false }];
        });
        const removedContracts = team.players
          .filter((player) => !rosteredPlayerIds.has(player.id) && player.contractEndSeason >= league.season)
          .map((player) => ({ playerId: player.id, playerName: player.name, position: player.position, nflTeam: player.nflTeam, salary: player.salary, endSeason: player.contractEndSeason, yearsRemaining: player.yearsRemaining, acquisition: player.acquisition, rookie: player.rookie, tagEligible: player.tagEligible, tagged: player.tagged, waiverTagged: player.waiverTagged }));
        const sleeperSettings = roster.settings ?? {};
        const sleeperWins = validSleeperNumber(sleeperSettings.wins);
        const sleeperLosses = validSleeperNumber(sleeperSettings.losses);
        const sleeperTies = validSleeperNumber(sleeperSettings.ties);
        const sleeperPointsFor = sleeperPoints(sleeperSettings.fpts, sleeperSettings.fpts_decimal);
        const sleeperPointsAgainst = sleeperPoints(sleeperSettings.fpts_against, sleeperSettings.fpts_against_decimal);
        const maxPF = sleeperPoints(sleeperSettings.ppts, sleeperSettings.ppts_decimal);
        batch.update(doc(database, "leagues", league.id, "teams", team.id), {
          players,
          deadContracts: [...team.deadContracts, ...removedContracts],
          sleeperUsername: userMatch.username ?? team.sleeperUsername,
          sleeperUserId: userMatch?.user_id ?? "",
          ...(sleeperWins !== undefined ? { sleeperWins } : {}),
          ...(sleeperLosses !== undefined ? { sleeperLosses } : {}),
          ...(sleeperTies !== undefined ? { sleeperTies } : {}),
          ...(sleeperPointsFor !== undefined ? { sleeperPointsFor } : {}),
          ...(sleeperPointsAgainst !== undefined ? { sleeperPointsAgainst } : {}),
          ...(maxPF !== undefined ? { maxPF } : {}),
        });
      }
      batch.update(doc(database, "leagues", league.id), { sleeperScoringSettings: scoringSettings });
      await batch.commit();
      const rosteredIds = [...rosteredPlayerIds];
      for (let i = 0; i < rosteredIds.length; i += 450) {
        const removeBatch = writeBatch(database);
        rosteredIds.slice(i, i + 450).forEach((id) => removeBatch.delete(doc(database, "leagues", league.id, "pool", id)));
        await removeBatch.commit();
      }
      if (notify) setNotice("Sleeper rosters synced. Existing contracts were preserved; new players have at least $1 contracts, with waiver bids applied.");
    } finally { setBusy(false); }
  };
  const syncDraftPicks = async (targetSleeperId = sleeperId): Promise<boolean> => {
    const activeSleeperId = targetSleeperId.trim();
    if (!activeSleeperId) throw new Error("Set a Sleeper league ID first.");
    if (!teams.length) throw new Error("Add teams before syncing Sleeper draft picks.");
    setDraftSyncing(true);
    try {
      const [usersResponse, rostersResponse, tradedPicksResponse] = await Promise.all([
        fetch(`https://api.sleeper.app/v1/league/${activeSleeperId}/users`),
        fetch(`https://api.sleeper.app/v1/league/${activeSleeperId}/rosters`),
        fetch(`https://api.sleeper.app/v1/league/${activeSleeperId}/traded_picks`),
      ]);
      const failedResponse = [
        { endpoint: "users", response: usersResponse },
        { endpoint: "rosters", response: rostersResponse },
        { endpoint: "traded picks", response: tradedPicksResponse },
      ].find(({ response }) => !response.ok);
      if (failedResponse) throw new Error(`Sleeper ${failedResponse.endpoint} request failed (${failedResponse.response.status}). Check the league ID and try again.`);
      const [users, rosters, tradedPicks] = await Promise.all([
        usersResponse.json() as Promise<SleeperLeagueUser[]>,
        rostersResponse.json() as Promise<SleeperLeagueRoster[]>,
        tradedPicksResponse.json() as Promise<SleeperTradedPick[]>,
      ]);

      const teamBySleeperUserId = new Map<string, string>();
      const sleeperUserIdByTeamId = new Map<string, string>();
      for (const team of teams) {
        const userMatch = findSleeperUser(users, team);
        if (!userMatch) {
          throw new Error(`Set a matching Sleeper username, display name, or user ID for ${team.name} before syncing draft picks.`);
        }
        if (teamBySleeperUserId.has(userMatch.user_id)) {
          throw new Error(`Sleeper user ${userMatch.username ?? userMatch.user_id} is linked to more than one team.`);
        }
        teamBySleeperUserId.set(userMatch.user_id, team.id);
        sleeperUserIdByTeamId.set(team.id, userMatch.user_id);
      }

      const teamByRosterId = new Map<string, string>();
      for (const roster of rosters) {
        const teamId = teamBySleeperUserId.get(roster.owner_id);
        if (!teamId) {
          throw new Error(`Sleeper roster ${roster.roster_id} is not linked to a league team. Check each team's Sleeper username, display name, or user ID.`);
        }
        teamByRosterId.set(String(roster.roster_id), teamId);
      }
      if (teamByRosterId.size !== teams.length || new Set(teamByRosterId.values()).size !== teams.length) {
        throw new Error("Sleeper roster count does not match the teams configured in this league.");
      }

      const upcomingPickSeasons = new Set([league.season + 1, league.season + 2]);
      const picksByTeam = new Map(teams.map((team) => [team.id, [] as DraftPick[]]));
      for (const roster of rosters) {
        const originalTeamId = teamByRosterId.get(String(roster.roster_id));
        if (!originalTeamId) throw new Error(`Sleeper roster ${roster.roster_id} could not be mapped.`);
        for (const season of upcomingPickSeasons) {
          for (let round = 1; round <= 3; round += 1) {
            picksByTeam.get(originalTeamId)?.push({
              season,
              round,
              originalTeamId,
              ownerTeamId: originalTeamId,
            });
          }
        }
      }
      for (const tradedPick of tradedPicks.filter((item) => upcomingPickSeasons.has(Number(item.season)))) {
        if (!Number.isInteger(tradedPick.round) || tradedPick.round < 1 || tradedPick.round > 3) continue;
        const originalTeamId = teamByRosterId.get(String(tradedPick.roster_id));
        const ownerTeamId = teamByRosterId.get(String(tradedPick.owner_id));
        if (!originalTeamId || !ownerTeamId) {
          throw new Error("A Sleeper traded pick belongs to a roster that is not linked to a league team.");
        }
        for (const [teamId, picks] of picksByTeam) {
          picksByTeam.set(teamId, picks.filter((pick) =>
            pick.season !== Number(tradedPick.season) ||
            pick.round !== tradedPick.round ||
            pick.originalTeamId !== originalTeamId,
          ));
        }
        picksByTeam.get(ownerTeamId)?.push({
          season: Number(tradedPick.season),
          round: tradedPick.round,
          originalTeamId,
          ownerTeamId,
        });
      }

      const batch = writeBatch(database);
      for (const team of teams) {
        const retainedPicks = team.picks.filter((pick) => !upcomingPickSeasons.has(pick.season));
        batch.update(doc(database, "leagues", league.id, "teams", team.id), {
          picks: [...retainedPicks, ...(picksByTeam.get(team.id) ?? [])],
          sleeperUserId: sleeperUserIdByTeamId.get(team.id),
        });
      }
      batch.update(doc(database, "leagues", league.id), { sleeperLeagueId: activeSleeperId });
      await batch.commit();
      return true;
    } finally { setDraftSyncing(false); }
  };
  const syncCurrentDraft = () => {
    if (!window.confirm(`Replace all ${league.season} rookie picks and their order with the current Sleeper draft? In-app pick trades for this season will be overwritten. This is only allowed before the rookie draft starts.`)) return;
    void run(async () => {
      const activeSleeperId = sleeperId.trim();
      if (!activeSleeperId || activeSleeperId !== league.sleeperLeagueId) throw new Error("Save the Sleeper league ID in settings before syncing the current draft.");
      if (!teams.length) throw new Error("Add teams before syncing the current draft.");
      setDraftSyncing(true);
      try {
        const [usersResponse, rostersResponse, draftsResponse] = await Promise.all([
          fetch(`https://api.sleeper.app/v1/league/${activeSleeperId}/users`),
          fetch(`https://api.sleeper.app/v1/league/${activeSleeperId}/rosters`),
          fetch(`https://api.sleeper.app/v1/league/${activeSleeperId}/drafts`),
        ]);
        const failed = [usersResponse, rostersResponse, draftsResponse].find((response) => !response.ok);
        if (failed) throw new Error(`Sleeper draft request failed (${failed.status}).`);
        const [users, rosters, drafts] = await Promise.all([
          usersResponse.json() as Promise<SleeperLeagueUser[]>,
          rostersResponse.json() as Promise<SleeperLeagueRoster[]>,
          draftsResponse.json() as Promise<SleeperDraft[]>,
        ]);
        const sleeperDraft = currentSleeperDraft(drafts, league.season);
        const tradesResponse = await fetch(`https://api.sleeper.app/v1/draft/${encodeURIComponent(sleeperDraft.draft_id)}/traded_picks`);
        if (!tradesResponse.ok) throw new Error(`Sleeper draft traded picks request failed (${tradesResponse.status}).`);
        const trades = await tradesResponse.json() as SleeperTradedPick[];
        await runTransaction(database, async (transaction) => {
          const leagueRef = doc(database, "leagues", league.id);
          const draftRef = doc(database, "leagues", league.id, "draft", "current");
          const teamRefs = teams.map((team) => doc(database, "leagues", league.id, "teams", team.id));
          const [leagueSnapshot, draftSnapshot, ...teamSnapshots] = await Promise.all([
            transaction.get(leagueRef), transaction.get(draftRef), ...teamRefs.map((ref) => transaction.get(ref)),
          ]);
          if (!leagueSnapshot.exists() || leagueSnapshot.data().season !== league.season || leagueSnapshot.data().sleeperLeagueId !== activeSleeperId || leagueSnapshot.data().seasonAdvancing || leagueSnapshot.data().draftResetting) {
            throw new Error("League settings changed or a season transition is in progress. Refresh and retry.");
          }
          const currentDraft = draftSnapshot.exists() ? draftSnapshot.data() as DraftState : emptyDraft;
          if (!canSyncCurrentDraft(currentDraft)) {
            throw new Error("The current rookie draft has already started. Its order and picks cannot be replaced.");
          }
          if (teamSnapshots.some((snapshot) => !snapshot.exists())) throw new Error("A team was removed. Refresh and retry.");
          const liveTeams = teamSnapshots.map((snapshot) => ({ ...snapshot.data(), id: snapshot.id } as Team));
          const teamByUser = new Map<string, string>();
          for (const team of liveTeams) {
            const match = findSleeperUser(users, team);
            if (!match || teamByUser.has(match.user_id)) throw new Error(`Link a unique Sleeper user to ${team.name} before syncing the draft.`);
            teamByUser.set(match.user_id, team.id);
          }
          const teamByRoster = new Map<number, string>();
          for (const roster of rosters) {
            const teamId = teamByUser.get(roster.owner_id);
            if (!teamId || teamByRoster.has(roster.roster_id)) throw new Error("Sleeper rosters could not be matched uniquely to league teams.");
            teamByRoster.set(roster.roster_id, teamId);
          }
          if (teamByRoster.size !== liveTeams.length || new Set(teamByRoster.values()).size !== liveTeams.length) throw new Error("Sleeper rosters do not match the league teams.");
          const { order, picks, orderType } = sleeperCurrentPicks(sleeperDraft, teamByRoster, teamByUser, trades, league.season);
          const nextTeams = liveTeams.map((team) => ({ ...team, picks: [...team.picks.filter((pick) => pick.season !== league.season), ...(picks.get(team.id) ?? [])] }));
          const nextLeague = { ...league, sleeperDraftOrder: order, sleeperDraftOrderType: orderType };
          nextTeams.forEach((team, index) => transaction.update(teamRefs[index], { picks: team.picks }));
          transaction.update(leagueRef, { sleeperDraftOrder: order, sleeperDraftOrderType: orderType });
          transaction.set(draftRef, { ...currentDraft, pickOrder: rookieDraftOrder(nextTeams, league.season, 1, nextLeague), lastActorEmail: emailKey(user.email ?? "") });
        });
      } finally { setDraftSyncing(false); }
    }, "Current rookie draft order and picks synced from Sleeper.");
  };
  syncRostersRef.current = syncRosters;
  syncDraftPicksRef.current = syncDraftPicks;
  useEffect(() => {
    if (!isCommissioner || !league.sleeperLeagueId.trim() || !teams.length) return;
    lastRosterSnapshot.current = null;
    lastTradedPicksSnapshot.current = null;
    lastLeagueSettingsSnapshot.current = null;
    let active = true;
    const lastSyncStorageKey = `dynasty-last-sleeper-auto-sync:${league.id}`;
    const shouldRunDailySync = () => localStorage.getItem(lastSyncStorageKey) !== localDateKey();
    const checkSleeper = async () => {
      if (!active || autoSyncInProgress.current || document.visibilityState !== "visible" || !shouldRunDailySync()) return;
      localStorage.setItem(lastSyncStorageKey, localDateKey());
      autoSyncInProgress.current = true;
      try {
        const [rostersResponse, tradedPicksResponse, leagueResponse] = await Promise.all([
          fetch(`https://api.sleeper.app/v1/league/${league.sleeperLeagueId}/rosters`),
          fetch(`https://api.sleeper.app/v1/league/${league.sleeperLeagueId}/traded_picks`),
          fetch(`https://api.sleeper.app/v1/league/${league.sleeperLeagueId}`),
        ]);
        if (!rostersResponse.ok || !tradedPicksResponse.ok || !leagueResponse.ok) {
          const failedResponse = [rostersResponse, tradedPicksResponse, leagueResponse].find((response) => !response.ok);
          throw new Error(`Sleeper change check failed (${failedResponse?.status ?? "unknown"}).`);
        }
        const [rosters, tradedPicks, sleeperLeague] = await Promise.all([
          rostersResponse.json() as Promise<SleeperLeagueRoster[]>,
          tradedPicksResponse.json() as Promise<SleeperTradedPick[]>,
          leagueResponse.json() as Promise<SleeperLeagueData>,
        ]);
        const rosterSignature = JSON.stringify(rosters.map((roster) => ({
          roster_id: roster.roster_id,
          owner_id: roster.owner_id,
          players: [...(roster.players ?? [])].sort(),
          reserve: [...(roster.reserve ?? [])].sort(),
          taxi: [...(roster.taxi ?? [])].sort(),
          settings: roster.settings ?? {},
        })).sort((a, b) => a.roster_id - b.roster_id));
        const tradedPicksSignature = JSON.stringify(tradedPicks.map((pick) => ({
          season: pick.season,
          round: pick.round,
          roster_id: pick.roster_id,
          owner_id: pick.owner_id,
        })).sort((a, b) => Number(a.season) - Number(b.season) ||
          a.round - b.round || a.roster_id - b.roster_id || a.owner_id - b.owner_id));
        const leagueSettingsSignature = JSON.stringify(sleeperScoringSettings(sleeperLeague.scoring_settings));
        if (!active) return;
        if (lastRosterSnapshot.current !== rosterSignature || lastLeagueSettingsSnapshot.current !== leagueSettingsSignature) {
          await syncRostersRef.current(league.sleeperLeagueId, false);
          lastRosterSnapshot.current = rosterSignature;
          lastLeagueSettingsSnapshot.current = leagueSettingsSignature;
        }
        if (lastTradedPicksSnapshot.current !== tradedPicksSignature) {
          const synced = await syncDraftPicksRef.current(league.sleeperLeagueId);
          if (synced) lastTradedPicksSnapshot.current = tradedPicksSignature;
        }
        setError((current) => current.startsWith("Automatic Sleeper sync failed:") ? "" : current);
      } catch (cause) {
        if (active) setError(`Automatic Sleeper sync failed: ${errorText(cause)}`);
      } finally {
        autoSyncInProgress.current = false;
        if (active) setAutoSyncLastCheckedAt(Date.now());
      }
    };
    let midnightTimer: number;
    const scheduleNextMidnight = () => {
      window.clearTimeout(midnightTimer);
      const now = new Date();
      const nextMidnight = new Date(now);
      nextMidnight.setHours(24, 0, 0, 0);
      midnightTimer = window.setTimeout(() => {
        void checkSleeper();
        scheduleNextMidnight();
      }, nextMidnight.getTime() - now.getTime());
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") void checkSleeper();
    };
    scheduleNextMidnight();
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      active = false;
      window.clearTimeout(midnightTimer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [isCommissioner, league.id, league.season, league.sleeperLeagueId, sleeperTeamLinks]);
  const clearRosters = () => {
    if (!window.confirm("Clear all team rosters and dead contracts? This cannot be undone.")) return;
    void run(async () => {
      for (let i = 0; i < teams.length; i += 450) {
        const batch = writeBatch(database);
        teams.slice(i, i + 450).forEach((team) => batch.update(doc(database, "leagues", league.id, "teams", team.id), { players: [], deadContracts: [] }));
        await batch.commit();
      }
    }, "All rosters and dead contracts cleared.");
  };
  const lockSeason = () => void run(async () => { await updateDoc(doc(database, "leagues", league.id), { seasonStarted: true }); }, "Contracts are now locked for this season.");
  const advanceSeason = () => {
    if (poolRefreshInProgress.current) {
      setError("Wait for the player pool refresh to finish before advancing the season.");
      return;
    }
    if (!window.confirm(`Advance to season ${league.season + 1}? Waivers will lock until both drafts are complete, expired contracts will leave rosters, and trade offers except those awaiting finalization will be deleted.`)) return;
    void run(async () => {
      const expired: PoolPlayer[] = [];
      const nextSeason = league.season + 1;
      const advanceStartedAt = Date.now();
      await runTransaction(database, async (transaction) => {
        const leagueRef = doc(database, "leagues", league.id);
        const current = await transaction.get(leagueRef);
        if (!current.exists() || current.data().season !== league.season || current.data().draftResetting) throw new Error("The season changed or the draft is resetting. Refresh and retry.");
        transaction.update(leagueRef, { waiversLocked: true, seasonAdvancing: true });
      });
      for (const team of teams) {
        const staying: Player[] = [];
        const taggedForNextSeason: string[] = [];
        for (const player of team.players) {
          if (player.yearsRemaining <= 1) {
            const tagEligible = player.acquisition !== "waiver" && player.tagEligible !== false;
            const alreadyTagged = player.tagged && player.tagEligible !== false;
            expired.push({
              id: player.id,
              name: player.name,
              position: player.position,
              nflTeam: player.nflTeam,
              adp: 9999,
              rookie: player.rookie,
              ...(tagEligible ? { tagEligibleTeamId: team.id } : {}),
              ...(alreadyTagged ? { matchTeamId: team.id } : {}),
            });
            if (alreadyTagged) taggedForNextSeason.push(player.id);
          } else staying.push({ ...player, yearsRemaining: player.yearsRemaining - 1, tagged: false });
        }
        await updateDoc(doc(database, "leagues", league.id, "teams", team.id), {
          players: staying,
          deadContracts: team.deadContracts.filter((contract) => contract.endSeason > league.season),
          picks: team.picks.filter((pick) => pick.season >= league.season + 1),
          franchiseTagsBySeason: {
            ...team.franchiseTagsBySeason,
            [String(nextSeason)]: taggedForNextSeason,
          },
        });
      }
      await runTransaction(database, async (transaction) => {
        const leagueRef = doc(database, "leagues", league.id);
        const current = await transaction.get(leagueRef);
        if (!current.exists() || current.data().season !== league.season || !current.data().seasonAdvancing) throw new Error("The season changed while advancing.");
        transaction.update(leagueRef, { season: nextSeason, seasonStarted: false, sleeperDraftOrder: {}, seasonAdvancing: false });
        transaction.set(doc(database, "leagues", league.id, "draft", "current"), { ...emptyDraft, lastActorEmail: emailKey(user.email ?? "") });
      });
      if (sleeperId.trim()) {
        try {
          await refreshPool(nextSeason);
        } catch (cause) {
          setError(`Season advanced, but the ${nextSeason} player pool could not be refreshed: ${errorText(cause)}`);
        }
      }
      for (const player of expired) {
        await setDoc(doc(database, "leagues", league.id, "pool", player.id), player, { merge: true });
      }
      try {
        const tradeSnapshots = await getDocs(collection(database, "leagues", league.id, "trades"));
        for (const tradeSnapshot of tradeSnapshots.docs) {
          await runTransaction(database, async (transaction) => {
            const current = await transaction.get(tradeSnapshot.ref);
            if (current.exists() && shouldRemoveTrade(current.data() as Trade, league.season, advanceStartedAt)) transaction.delete(tradeSnapshot.ref);
          });
        }
      } catch (cause) {
        throw new Error(`The season advanced, but trade cleanup failed: ${errorText(cause)}`);
      }
    }, "League advanced to the next season.");
  };
  const savePickChange = (change: (liveTeams: Team[]) => Team[]) => runTransaction(database, async (transaction) => {
    const draftRef = doc(database, "leagues", league.id, "draft", "current");
    const teamRefs = teams.map((team) => doc(database, "leagues", league.id, "teams", team.id));
    const [draftSnapshot, ...teamSnapshots] = await Promise.all([transaction.get(draftRef), ...teamRefs.map((ref) => transaction.get(ref))]);
    if (teamSnapshots.some((snapshot) => !snapshot.exists())) throw new Error("Team data changed. Refresh and retry.");
    const before = teamSnapshots.map((snapshot) => ({ ...snapshot.data(), id: snapshot.id } as Team));
    const after = change(before);
    const currentDraft = draftSnapshot.exists() ? draftSnapshot.data() as DraftState : emptyDraft;
    const pickOrder = pickOrderAfterChange(before, after, league, currentDraft);
    after.forEach((team, index) => {
      if (team !== before[index]) transaction.update(teamRefs[index], { picks: team.picks });
    });
    if (pickOrder) transaction.update(draftRef, { pickOrder, lastActorEmail: emailKey(user.email ?? "") });
  });
  const assignPicks = (targets: Team[]) => void run(async () => {
    const targetIds = new Set(targets.map((team) => team.id));
    await savePickChange((liveTeams) => liveTeams.map((team) => {
      if (!targetIds.has(team.id)) return team;
      const missing = Array.from({ length: 3 }, (_, index): DraftPick => ({ season: league.season, round: index + 1, originalTeamId: team.id, ownerTeamId: team.id }))
        .filter((pick) => !liveTeams.some((owner) => owner.picks.some((current) =>
          current.season === pick.season && current.round === pick.round && current.originalTeamId === pick.originalTeamId)));
      return missing.length ? { ...team, picks: [...team.picks, ...missing] } : team;
    }));
  }, "Rookie draft picks assigned.");
  const renameTeam = (team: Team) => {
    const name = window.prompt("New team name", team.name)?.trim();
    if (name && name !== team.name) updateTeam(team, { name });
  };
  const changePickOwner = (pick: DraftPick, ownerId: string) => void run(async () => {
    const currentOwner = teams.find((team) => team.picks.some((item) => item.season === pick.season && item.round === pick.round && item.originalTeamId === pick.originalTeamId && item.ownerTeamId === team.id));
    const nextOwner = teams.find((team) => team.id === ownerId);
    if (!currentOwner || !nextOwner) throw new Error("Pick owner could not be found.");
    if (currentOwner.id === nextOwner.id) return;
    await savePickChange((liveTeams) => {
      const pickKey = (item: DraftPick) => `${item.season}:${item.round}:${item.originalTeamId}`;
      const moving = liveTeams.find((team) => team.id === currentOwner.id)?.picks
        .find((item) => pickKey(item) === pickKey(pick) && item.ownerTeamId === currentOwner.id);
      if (!moving) throw new Error("That pick is no longer owned by this team.");
      return liveTeams.map((team) => {
        if (team.id !== currentOwner.id && team.id !== nextOwner.id) return team;
        const picks = team.picks.filter((item) => pickKey(item) !== pickKey(pick));
        return { ...team, picks: team.id === nextOwner.id ? [...picks, { ...moving, ownerTeamId: team.id }] : picks };
      });
    });
  }, "Draft pick ownership updated.");
  if (!visible) return null;
  return <div className="view-stack"><div className="commissioner-banner"><div className="metric-icon gold"><Crown /></div><div><p className="eyebrow">LEAGUE ADMINISTRATION</p><h2>Commissioner console</h2><p>League-wide controls, integrations, and season operations.</p></div></div>
    <section className="panel"><div className="panel-heading"><div><p className="eyebrow">LEAGUE CONFIGURATION</p><h3>Rules & schedule</h3></div><Settings size={19} className="muted-icon" /></div><form onSubmit={saveSettings}><div className="settings-grid"><label>League name<input name="name" defaultValue={league.name} required /></label><label>Season<input name="season" type="number" defaultValue={league.season} required /></label><label>Salary cap ($)<input name="salaryCap" type="number" defaultValue={league.salaryCap} required /></label><label>Active roster limit<input name="rosterLimit" type="number" defaultValue={league.rosterLimit} required /></label><label>IR spots<input name="irLimit" type="number" defaultValue={league.irLimit} required /></label><label>Taxi spots<input name="taxiLimit" type="number" defaultValue={league.taxiLimit} required /></label><label>Bid increment ($)<input name="bidIncrement" type="number" min="1" defaultValue={league.bidIncrement} required /></label><label>Match window (minutes)<input name="matchMinutes" type="number" min="1" defaultValue={league.matchMinutes ?? 5} required /></label><label>Contract lock deadline<input name="contractLockAt" type="datetime-local" defaultValue={league.contractLockAt} /></label><label>Rookie draft<input name="rookieDraftAt" type="datetime-local" defaultValue={league.rookieDraftAt} /></label><label>Free agent draft<input name="freeAgentDraftAt" type="datetime-local" defaultValue={league.freeAgentDraftAt} /></label><label>Sleeper league ID<input value={sleeperId} onChange={(e) => setSleeperId(e.target.value)} /></label></div><div className="settings-actions"><button className="primary">Save league settings</button><button type="button" className={league.seasonStarted ? "danger-outline" : "quiet-button"} onClick={lockSeason}>{league.seasonStarted ? "Contracts locked" : "Lock contracts for season"}</button></div></form></section>
    <section className="panel"><div className="panel-heading"><div><p className="eyebrow">TEAM ROSTER</p><h3>Teams & managers</h3></div><span className="count-pill">{teams.length} teams</span></div><div className="inline-form team-add-form"><input value={teamName} onChange={(e) => setTeamName(e.target.value)} placeholder="Team name" /><input value={ownerEmail} onChange={(e) => setOwnerEmail(e.target.value)} type="email" placeholder="Manager email" /><input value={sleeperUsername} onChange={(e) => setSleeperUsername(e.target.value)} placeholder="Sleeper username, display name, or user ID (optional)" /><button className="primary" onClick={addTeam}><Plus size={15} /> Add team</button></div><div className="team-admin-list">{teams.map((team) => <div className="team-admin-row" key={team.id}><div className="team-admin-id"><div className="avatar">{team.name.slice(0, 1)}</div><span><b>{team.name}</b><small>{team.ownerEmail}</small></span></div><input aria-label="Sleeper username, display name, or user ID" placeholder="Sleeper username, display name, or user ID" defaultValue={team.sleeperUsername ?? ""} onBlur={(e) => e.target.value !== (team.sleeperUsername ?? "") && updateTeam(team, { sleeperUsername: e.target.value, sleeperUserId: "" })} /><label className="max-pf">Max PF<input type="number" min="0" defaultValue={team.maxPF || ""} onBlur={(e) => Number(e.target.value) !== team.maxPF && updateTeam(team, { maxPF: Number(e.target.value) })} /></label><label className="check-label"><input type="checkbox" checked={team.isPlayoffTeam} onChange={(e) => updateTeam(team, { isPlayoffTeam: e.target.checked })} /> Playoff team</label><button className="quiet-button" onClick={() => renameTeam(team)}>Rename</button><button className="quiet-button" onClick={() => setSelectedRosterId(selectedRosterId === team.id ? "" : team.id)}>{selectedRosterId === team.id ? "Close roster" : "Manage roster"}</button><button className="quiet-button" onClick={() => assignPicks([team])}>Assign picks</button><button className="icon-danger" aria-label="Remove team" onClick={() => removeTeam(team)}><Trash2 size={15} /></button></div>)}</div></section>
    {selectedRoster && <section className="panel"><div className="panel-heading"><div><p className="eyebrow">COMMISSIONER ROSTER OVERRIDE</p><h3>{selectedRoster.name}</h3></div><button className="quiet-button" onClick={() => setSelectedRosterId("")}>Close</button></div><TeamView key={selectedRoster.id} league={league} teams={teams} team={selectedRoster} ownerTeam={null} commissioner={true} allowTeamSelection={false} run={run} /></section>}
    <section className="panel">
      <div className="panel-heading"><div><p className="eyebrow">ROOKIE DRAFT</p><h3>Draft pick ownership</h3></div><button type="button" className="quiet-button" disabled={!teams.length} onClick={() => assignPicks(teams)}>Assign all {league.season} picks</button></div>
      <p className="table-note">Change an owner to move a pick. Moves update the draft board and turn order; used picks and the pick on the block are locked until the draft is reset.</p>
      {allPicks.length ? allPicks.map((pick) => {
        const ownerId = teams.find((team) => team.picks.some((item) =>
          item.season === pick.season && item.round === pick.round &&
          item.originalTeamId === pick.originalTeamId && item.ownerTeamId === team.id,
        ))?.id ?? "";
        const original = teams.find((team) => team.id === pick.originalTeamId)?.name ?? "Unknown";
        const pickNumber = sleeperPickNumber(pick);
        return <div className="draft-toggle-row draft-pick-owner-row" key={`${pick.season}-${pick.round}-${pick.originalTeamId}`}>
          <div>
            <b>{pick.season} · Round {pick.round}{pickNumber ? ` · ${pick.season === league.season + 1 ? "Projected " : ""}Pick #${pickNumber}` : ""} · {original}</b>
            <small>Current owner: {teams.find((team) => team.id === ownerId)?.name ?? "Unassigned"}</small>
          </div>
          <select className="pick-owner-select" value={ownerId} onChange={(e) => changePickOwner(pick, e.target.value)}>
            <option value="" disabled>Unassigned</option>
            {teams.map((team) => <option value={team.id} key={team.id}>{team.name}</option>)}
          </select>
        </div>;
      }) : <EmptyState title="No draft picks assigned" text="Sync future picks from Sleeper, or use “Assign picks” next to a team to add its current-season original-round picks." />}
    </section>
    <section className="panel">
      <div className="panel-heading"><div><p className="eyebrow">COMMISSIONER IMPORT</p><h3>Import contracts from CSV</h3></div><ClipboardList size={19} className="muted-icon" /></div>
      <p className="panel-description">Load a CSV with TeamName, PlayerName, Pos, NFLTeam, Salary, Years, Roster status, and Waiver tag columns. Player names are matched to Sleeper records; blank positions are inferred from Sleeper. Existing players are updated, cut rows become dead contracts, and players omitted from the CSV are left unchanged.</p>
      <div className="csv-import-controls">
        <label className="csv-file-label">Contract CSV<input type="file" accept=".csv,text/csv" onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          if (!file) return;
          void run(async () => {
            setCsvBusy(true);
            try { await loadContractCsv(file); } finally { setCsvBusy(false); }
          }, "CSV loaded. Next, match player names to Sleeper.");
        }} /></label>
        {csvFileName && <span className="csv-filename">{csvFileName} · {csvRows.length} rows</span>}
        <button className="quiet-button" disabled={csvBusy || !csvRows.length} onClick={() => void run(matchCsvToSleeper)}>{csvBusy ? "Loading…" : sleeperPlayers.length ? "Refresh Sleeper matches" : "Match names to Sleeper"}</button>
      </div>
      {csvRows.length > 0 && <div className="csv-import-review">
        {sleeperPlayers.length > 0 && <>
          <div className="csv-import-summary">
            <span>{importPreview.filter((item) => item.player).length} / {csvRows.length} players matched</span>
            <span>{unresolvedTeamNames.length} team names to map</span>
            <span>{duplicateImports.size} duplicate team/player rows</span>
          </div>
          {unresolvedTeamNames.length > 0 && <div className="csv-unmatched-list"><b>Map CSV teams to league teams</b>{unresolvedTeamNames.map((name) => {
            const key = normalizeTeamName(name);
            return <label className="csv-match-row" key={key}><span>{name}</span><select value={teamOverrides[key] ?? ""} onChange={(event) => setTeamOverrides((current) => ({ ...current, [key]: event.target.value }))}><option value="">Select league team</option>{teams.map((team) => <option value={team.id} key={team.id}>{team.name}</option>)}</select></label>;
          })}</div>}
          {unresolvedPlayers.length > 0 && <div className="csv-unmatched-list"><b>Resolve player matches ({unresolvedPlayers.length})</b>{unresolvedPlayers.slice(0, 30).map((item) => {
            const row = item.row;
            const options = playerOptionsFor(row);
            const selectedId = playerOverrides[row.rowNumber] ?? (item.candidates.length === 1 ? item.candidates[0].id : "");
            return <div className="csv-match-row" key={row.rowNumber}><span>{row.playerName} <small>Row {row.rowNumber}{row.position ? ` · ${row.position}` : ""}{item.candidates.length > 1 ? " · ambiguous name" : " · no exact match"}</small></span><div className="csv-player-picker"><input aria-label={`Search Sleeper players for ${row.playerName}`} value={playerSearch[row.rowNumber] ?? row.playerName} onChange={(event) => setPlayerSearch((current) => ({ ...current, [row.rowNumber]: event.target.value }))} placeholder="Search Sleeper names" /><select aria-label={`Choose Sleeper match for ${row.playerName}`} value={selectedId} onChange={(event) => setPlayerOverrides((current) => ({ ...current, [row.rowNumber]: event.target.value }))}><option value="">Select Sleeper player</option>{options.map((player) => <option key={player.id} value={player.id}>{player.name} · {player.position} · {player.nflTeam || "FA"}</option>)}</select></div></div>;
          })}{unresolvedPlayers.length > 30 && <small>Only the first 30 unresolved rows are shown. Resolve them and continue with the remaining rows.</small>}</div>}
          <div className="table-wrap csv-preview-table"><table><thead><tr><th>CSV team</th><th>CSV player</th><th>Sleeper match</th><th>Contract</th><th>Status</th></tr></thead><tbody>{importPreview.slice(0, 12).map(({ row, teamId, player }) => <tr key={row.rowNumber}><td>{teams.find((team) => team.id === teamId)?.name ?? row.teamName}</td><td>{row.playerName}</td><td>{player ? `${player.name} · ${player.position}` : "Needs match"}</td><td>${row.salary} · {row.years}y</td><td>{row.status === "cut" ? "Dead contract" : "Roster"}</td></tr>)}</tbody></table>{csvRows.length > 12 && <p className="table-note">Previewing 12 of {csvRows.length} rows.</p>}</div>
          <button className="primary" disabled={csvBusy || unresolvedTeamNames.length > 0 || unresolvedPlayers.length > 0 || duplicateImports.size > 0} onClick={() => void run(importContracts)}>Import {csvRows.length} contracts</button>
        </>}
      </div>}
    </section>
    <section className="panel"><div className="panel-heading"><div><p className="eyebrow">SLEEPER INTEGRATION</p><h3>Sync your league data</h3></div><RefreshCw size={19} className="muted-icon" /></div><p className="panel-description">Use the Sleeper league ID from your league URL. Add each manager’s Sleeper username, display name, or user ID above before syncing rosters or draft picks. Roster and traded-pick changes are checked once per day at midnight while this commissioner account is open in a visible browser tab. Future rookie picks for seasons {league.season + 1} and {league.season + 2} include Sleeper trades. Sync the current draft manually before it starts; this replaces current-season picks with Sleeper’s order and trades. New players start at $1; completed waiver bids set the contract salary (minimum $1). Refreshing the player pool loads the league season’s ADP and regular-season projections; search rank is used if ADP is unavailable.</p>{autoSyncLastCheckedAt !== null && <p className="table-note" aria-live="polite">Last Sleeper check: {new Date(autoSyncLastCheckedAt).toLocaleTimeString()}.</p>}<div className="settings-actions"><button className="primary" disabled={syncing || !sleeperId} onClick={() => void run(refreshPool, "Player pool refreshed.")}>{syncing ? "Refreshing…" : "Refresh player pool"}</button><button className="quiet-button" disabled={busy || !sleeperId} onClick={() => void run(syncRosters, "Sleeper rosters synced.")}>{busy ? "Syncing…" : "Sync rosters from Sleeper"}</button><button className="quiet-button" disabled={draftSyncing || !sleeperId} onClick={syncCurrentDraft}>Sync current rookie draft</button><button className="quiet-button" disabled={draftSyncing || !sleeperId} onClick={() => void run(async () => { await syncDraftPicks(); }, "Future rookie picks synced from Sleeper.")}>{draftSyncing ? "Syncing picks…" : "Sync future rookie picks"}</button><button className="danger-outline" onClick={clearRosters}>Clear all rosters</button></div></section>
    <section className="panel"><div className="panel-heading"><div><p className="eyebrow">SEASON OPERATIONS</p><h3>Advance league season</h3></div><CalendarDays size={19} className="muted-icon" /></div><p className="panel-description">Advance contracts by one season, release expired players, carry remaining deals forward, clear expired dead money, and reset the draft room. Only tagged, tag-eligible expirations are retained in the player pool with matching rights.</p><button className="danger-outline" onClick={advanceSeason}>Advance to season {league.season + 1}</button></section>
  </div>;
}

function EmptyState({ title, text }: { title: string; text: string }) {
  return <div className="empty-state"><div><ClipboardList size={20} /></div><b>{title}</b><span>{text}</span></div>;
}
