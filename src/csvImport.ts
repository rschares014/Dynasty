import type { Position } from "./model";

export interface ContractCsvRow {
  rowNumber: number;
  teamName: string;
  playerName: string;
  position: Position | "";
  nflTeam: string;
  salary: number;
  years: number;
  status: "roster" | "cut";
  waiverTag: boolean;
}

export interface SleeperMatchRecord {
  id: string;
  name: string;
  position: Position;
  nflTeam: string;
  rookie: boolean;
}

const supportedPositions: Position[] = ["QB", "RB", "WR", "TE", "DEF", "K", "DB"];

function readCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;

  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (quoted) {
      if (character === '"' && text[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (character === '"') {
        quoted = false;
      } else {
        field += character;
      }
    } else if (character === '"' && field.length === 0) {
      quoted = true;
    } else if (character === ",") {
      row.push(field);
      field = "";
    } else if (character === "\n" || character === "\r") {
      row.push(field);
      field = "";
      if (row.some((cell) => cell.trim())) rows.push(row);
      row = [];
      if (character === "\r" && text[index + 1] === "\n") index += 1;
    } else {
      field += character;
    }
  }

  if (quoted) throw new Error("The CSV contains an unclosed quoted field.");
  row.push(field);
  if (row.some((cell) => cell.trim())) rows.push(row);
  return rows;
}

export function parseContractCsv(text: string): ContractCsvRow[] {
  const records = readCsv(text.replace(/^\uFEFF/, ""));
  if (records.length < 2) throw new Error("The CSV has no player rows.");

  const headerKeys = records[0].map((header) => header.trim().toLowerCase().replace(/[^a-z0-9]/g, ""));
  const columns = ["teamname", "playername", "pos", "nflteam", "salary", "years", "rosterstatus", "waivertag"];
  const indexes = columns.map((column) => headerKeys.indexOf(column));
  const missing = columns.filter((_, index) => indexes[index] < 0);
  if (missing.length) throw new Error(`Missing CSV columns: ${missing.join(", ")}.`);

  return records.slice(1).map((cells, index) => {
    const rowNumber = index + 2;
    const value = (columnIndex: number) => (cells[indexes[columnIndex]] ?? "").trim();
    const teamName = value(0);
    const playerName = value(1);
    const rawPosition = value(2).toUpperCase();
    const nflTeam = value(3);
    const rawSalary = value(4);
    const rawYears = value(5);
    const rawStatus = value(6).toLowerCase();
    const rawWaiverTag = value(7).toLowerCase();

    if (!teamName || !playerName) throw new Error(`CSV row ${rowNumber}: team and player names are required.`);
    if (rawPosition && !supportedPositions.includes(rawPosition as Position)) {
      throw new Error(`CSV row ${rowNumber}: unsupported position "${rawPosition}".`);
    }
    if (!/^\d+$/.test(rawSalary)) throw new Error(`CSV row ${rowNumber}: salary must be a whole number.`);
    if (!/^[1-5]$/.test(rawYears)) throw new Error(`CSV row ${rowNumber}: years must be between 1 and 5.`);
    if (rawStatus !== "roster" && rawStatus !== "cut") {
      throw new Error(`CSV row ${rowNumber}: roster status must be "roster" or "cut".`);
    }
    if (rawWaiverTag !== "yes" && rawWaiverTag !== "no") {
      throw new Error(`CSV row ${rowNumber}: waiver tag must be "yes" or "no".`);
    }

    return {
      rowNumber,
      teamName,
      playerName,
      position: rawPosition as Position | "",
      nflTeam,
      salary: Number(rawSalary),
      years: Number(rawYears),
      status: rawStatus,
      waiverTag: rawWaiverTag === "yes",
    };
  });
}

export function normalizePlayerName(name: string): string {
  return name.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function normalizeTeamName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, " ");
}

function withoutSuffix(name: string): string {
  return normalizePlayerName(name).replace(/(jr|sr|ii|iii|iv|v)$/i, "");
}

export function findSleeperMatches(row: ContractCsvRow, players: SleeperMatchRecord[]): SleeperMatchRecord[] {
  const exact = players.filter((player) =>
    normalizePlayerName(player.name) === normalizePlayerName(row.playerName) &&
    (!row.position || player.position === row.position),
  );
  if (exact.length) return exact;

  const baseName = withoutSuffix(row.playerName);
  return players.filter((player) =>
    withoutSuffix(player.name) === baseName &&
    (!row.position || player.position === row.position),
  );
}
