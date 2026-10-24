import type { DataSource } from '../domain/types.js';
import type { ToolInfo } from '../repositories/types.js';

export interface ToolCallResult {
  tool: string;
  role: 'holdings' | 'snapshot';
  args: Record<string, unknown>;
  /** Display label of the asset type this call was made for, when the tool is per asset type. */
  assetType?: string;
  payload: unknown;
  error: string | null;
}

export interface PortfolioFetch {
  tools: ToolInfo[];
  calls: ToolCallResult[];
  warnings: string[];
}

export type AuthMethod = 'oauth' | 'static_token' | 'mock' | 'not_configured';

/** The INDmoney integration surface used by the sync service and routes. */
export interface PortfolioSource {
  readonly dataSource: DataSource;
  readonly serverUrl: string;
  authMethod(): AuthMethod;
  isAuthorized(): Promise<boolean>;
  startAuthorization(): Promise<{ authorized: true } | { authorized: false; authorizationUrl: string }>;
  completeAuthorization(code: string, state: string | undefined): Promise<void>;
  disconnect(): Promise<void>;
  listTools(): Promise<ToolInfo[]>;
  fetchPortfolio(): Promise<PortfolioFetch>;
}

export class AuthorizationRequiredError extends Error {
  constructor(message = 'INDmoney authorization is required. Connect your account on the Data Connections page.') {
    super(message);
  }
}

export class NotConfiguredError extends Error {}
