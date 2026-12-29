import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {PrismaPg} from "@prisma/adapter-pg";
import {PostgreSqlContainer, type StartedPostgreSqlContainer} from "@testcontainers/postgresql";
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi} from "vitest";
import {PrismaClient} from "@/generated/prisma/client";

const {transferCoins, burnUserCoins, getSystemAccountBalance} = vi.hoisted(() => ({
  transferCoins: vi.fn(),
  burnUserCoins: vi.fn(),
  getSystemAccountBalance: vi.fn(),
}));

vi.mock("@chauffagistes/cmn", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@chauffagistes/cmn")>();
  return {
    ...actual,
    WalletAPIClient: vi.fn().mockImplementation(function () {
      return {transferCoins, burnUserCoins, getSystemAccountBalance};
    }),
  };
});

vi.mock("@/clients/referee", () => ({getBattleStatus: vi.fn()}));

import {InsufficientCoinsError} from "@chauffagistes/cmn";
import {getBattleStatus} from "@/clients/referee";
import {deleteAccount} from "@/services/accounts/deletedAccounts";
import {dispatchOutboxBatch} from "@/services/payouts/dispatch";
import {reconcileEscrowBalances} from "@/services/reconciliation/reconcileEscrow";
import {cancelBattle} from "@/services/settlement/cancelBattle";
import {settleBattle} from "@/services/settlement/settleBattle";

const execFileAsync = promisify(execFile);

let container: StartedPostgreSqlContainer;
let db: PrismaClient;

const past = () => new Date(Date.now() - 60_000);

async function createBet(userId: number, winnerIndex: number, status: "pending" | "confirmed" = "confirmed") {
  return db.bet.create({
    data: {battleId: "7", userId, amount: 100, status, betOnWinner: {create: {winnerIndex}}},
  });
}

async function createLine(userId: number, key: string, direction: "debit_to_escrow" | "escrow_to_winner") {
  return db.payoutOutbox.create({
    data: {battleId: "7", userId, amount: 100, direction, idempotencyKey: key, nextAttemptAt: past()},
  });
}

const lines = () => db.payoutOutbox.findMany({orderBy: [{userId: "asc"}, {id: "asc"}]});

describe("suppression de compte", () => {
  beforeAll(async () => {
    container = await new PostgreSqlContainer("postgres:17-alpine").start();
    const connectionString = container.getConnectionUri();
    await execFileAsync("npx", ["prisma", "migrate", "deploy"], {
      cwd: process.cwd(),
      env: {...process.env, DATABASE_URL: connectionString},
    });
    db = new PrismaClient({adapter: new PrismaPg({connectionString})});
  }, 120_000);

  afterAll(async () => {
    await db?.$disconnect();
    await container?.stop();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getBattleStatus).mockResolvedValue({
      battle_id: 7,
      owner_user_id: 1,
      rounds: 10,
      contenders_base_pv: 100,
      start_height: 1,
      is_finished: true,
      current_round: 10,
      hits: [],
      contender_info: [
        {name: "alpha", pv: 3, current_round_best_diff: 0},
        {name: "beta", pv: 0, current_round_best_diff: 0},
      ],
    });
  });

  afterEach(async () => {
    await db.payoutOutbox.deleteMany();
    await db.betOnWinner.deleteMany();
    await db.bet.deleteMany();
    await db.battleSettlement.deleteMany();
    await db.battleRefund.deleteMany();
    await db.battleClosure.deleteMany();
    await db.deletedAccount.deleteMany();
  });

  it("garde les paris, annule les lignes pending et void les paris non débités, de façon idempotente", async () => {
    const confirmed = await createBet(10, 1);
    const pending = await createBet(10, 1, "pending");
    await createLine(10, `bet:7:${pending.id}`, "debit_to_escrow");
    await createLine(11, "settle:7:11", "escrow_to_winner");

    await Promise.all([deleteAccount(db, "10"), deleteAccount(db, "10")]);
    await deleteAccount(db, "10");

    expect((await lines()).map((line) => line.status)).toEqual(["cancelled", "pending"]);
    expect((await db.bet.findUnique({where: {id: confirmed.id}}))?.status).toBe("confirmed");
    expect((await db.bet.findUnique({where: {id: pending.id}}))?.status).toBe("void");
    expect(await db.deletedAccount.count()).toBe(1);
  });

  it("au règlement, ne change pas la part des autres et garde en escrow celle du compte supprimé", async () => {
    await createBet(10, 1);
    await createBet(11, 1);
    await createBet(12, 2);
    await deleteAccount(db, "10");

    await settleBattle(db, 7);

    expect((await lines()).map(({userId, amount}) => [Number(userId), Number(amount)])).toEqual([[11, 150]]);
    await db.payoutOutbox.updateMany({data: {status: "dispatched"}});
    getSystemAccountBalance.mockResolvedValue(150);
    expect(await reconcileEscrowBalances(db)).toEqual([]);
  });

  it("à l'annulation d'une bataille, ne rembourse pas le compte supprimé", async () => {
    await createBet(10, 1);
    await createBet(11, 2);
    await deleteAccount(db, "10");

    await cancelBattle(db, 7);

    expect((await lines()).map((line) => Number(line.userId))).toEqual([11]);
  });

  it("rejoue un versement refusé, puis l'annule quand la suppression arrive, même s'il est dead", async () => {
    await createLine(10, "settle:7:10", "escrow_to_winner");
    transferCoins.mockRejectedValue(new InsufficientCoinsError());

    await dispatchOutboxBatch(db);
    expect((await lines())[0]).toMatchObject({status: "pending", attempts: 1});

    await db.payoutOutbox.updateMany({data: {status: "dead"}});
    await deleteAccount(db, "10");
    expect((await lines())[0]).toMatchObject({status: "cancelled", lastError: "account deleted"});
  });

  it("attend le dispatch en cours et ne réécrit pas une ligne déjà payée", async () => {
    await createLine(10, "settle:7:10", "escrow_to_winner");
    let release!: () => void;
    let called!: () => void;
    const inFlight = new Promise<void>((resolve) => (called = resolve));
    transferCoins.mockImplementation(() => {
      called();
      return new Promise<void>((resolve) => (release = resolve));
    });

    const dispatch = dispatchOutboxBatch(db);
    await inFlight;
    const deletion = deleteAccount(db, "10");
    await new Promise((resolve) => setTimeout(resolve, 200));
    release();
    await Promise.all([dispatch, deletion]);

    expect((await lines())[0].status).toBe("dispatched");
  });

  it("annule au lieu de rejouer un transfert refusé par le wallet", async () => {
    await createLine(10, "settle:7:10", "escrow_to_winner");
    await db.deletedAccount.create({data: {userId: 10}});

    await dispatchOutboxBatch(db);

    expect(transferCoins).not.toHaveBeenCalled();
    expect((await lines())[0].status).toBe("cancelled");
  });

  it("ne signale pas comme dérive le montant d'une ligne annulée", async () => {
    await db.battleSettlement.create({data: {battleId: "7", potTotal: 100, breakdown: {}}});
    await createLine(10, "settle:7:10", "escrow_to_winner");
    await deleteAccount(db, "10");

    getSystemAccountBalance.mockResolvedValue(100);
    expect(await reconcileEscrowBalances(db)).toEqual([]);
    getSystemAccountBalance.mockResolvedValue(101);
    expect(await reconcileEscrowBalances(db)).toHaveLength(1);
  });
});
