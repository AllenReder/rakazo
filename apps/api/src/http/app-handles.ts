import type {
  AgentRuntime,
  JobPublisher,
  MessagingSurface,
  NotificationProvider,
  SandboxProvider,
  TransactionalEmailProvider,
} from "@rakazo/adapter-kit";
import type { ConnectorRegistry, createRunExecutor } from "@rakazo/adapters";
import type { PrismaClient } from "@rakazo/db";
import type { Hono } from "hono";
import type { AppLifecycle } from "./app-lifecycle.js";

/** What a built API exposes, apart from its vendor connectors. */
export interface BaseAppHandles extends AppLifecycle {
  app: Hono;
  prisma: PrismaClient;
  jobs: JobPublisher;
  sandbox: SandboxProvider;
  connectors: ConnectorRegistry;
  messaging?: MessagingSurface;
  email?: TransactionalEmailProvider;
  notifications: NotificationProvider;
  executor: ReturnType<typeof createRunExecutor>;
  runtime: AgentRuntime;
  warmPluginMarketplace: () => Promise<void>;
}
