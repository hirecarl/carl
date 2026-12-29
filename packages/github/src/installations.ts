import { CarlError, orgId, workspaceId } from "@carl/core";
import type { OrgId } from "@carl/core";
import { createDb, githubInstallations, slackInstallations } from "@carl/db";
import { and, eq, isNull, lte, or } from "drizzle-orm";

export const githubDeliveryIntervalMs = 5 * 60_000;

export class GitHubInstallationConflictError extends CarlError<"installation_conflict"> {
  constructor() {
    super("installation_conflict", "GitHub installation is already linked to another organization");
  }
}

type Installation = typeof githubInstallations.$inferInsert & {
  installationId: number;
  orgId: OrgId;
};

export class D1GitHubInstallations {
  private readonly db;

  constructor(database: D1Database) {
    this.db = createDb(database);
  }

  async link(installation: Installation): Promise<void> {
    const inserted = await this.db
      .insert(githubInstallations)
      .values(installation)
      .onConflictDoNothing({ target: githubInstallations.installationId })
      .returning({ id: githubInstallations.installationId });
    if (
      inserted.length ||
      (await this.findOrgFor(installation.installationId)) === installation.orgId
    ) {
      return;
    }
    throw new GitHubInstallationConflictError();
  }

  async recordEvent(installationId: number, receivedAt: number): Promise<boolean> {
    const { lastEventAt } = githubInstallations;
    const result = await this.db
      .update(githubInstallations)
      .set({ lastEventAt: receivedAt })
      .where(
        and(
          eq(githubInstallations.installationId, installationId),
          or(isNull(lastEventAt), lte(lastEventAt, receivedAt - githubDeliveryIntervalMs)),
        ),
      )
      .run();
    return result.meta.changes > 0;
  }

  listForOrg(org: OrgId) {
    return this.db
      .select({
        installationId: githubInstallations.installationId,
        accountLogin: githubInstallations.accountLogin,
        linkedAt: githubInstallations.linkedAt,
        lastEventAt: githubInstallations.lastEventAt,
      })
      .from(githubInstallations)
      .where(eq(githubInstallations.orgId, org))
      .orderBy(githubInstallations.accountLogin)
      .all();
  }

  async findOrgFor(installationId: number) {
    const row = await this.db
      .select({ orgId: githubInstallations.orgId })
      .from(githubInstallations)
      .where(eq(githubInstallations.installationId, installationId))
      .get();
    return row && orgId.parse(row.orgId);
  }

  async workspacesFor(installationId: number) {
    const rows = await this.db
      .select({ workspaceId: slackInstallations.teamId, orgId: githubInstallations.orgId })
      .from(githubInstallations)
      .innerJoin(slackInstallations, eq(slackInstallations.orgId, githubInstallations.orgId))
      .where(eq(githubInstallations.installationId, installationId))
      .all();
    return rows.map((row) => ({
      workspaceId: workspaceId.parse(row.workspaceId),
      orgId: orgId.parse(row.orgId),
    }));
  }

  async remove(installationId: number, org: OrgId): Promise<void> {
    await this.db
      .delete(githubInstallations)
      .where(
        and(
          eq(githubInstallations.installationId, installationId),
          eq(githubInstallations.orgId, org),
        ),
      )
      .run();
  }
}
