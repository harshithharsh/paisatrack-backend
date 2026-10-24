import type { ToolInfo } from '../repositories/types.js';
import type { PortfolioFetch, PortfolioSource } from './types.js';

/**
 * MOCK DATA FOR UI DEVELOPMENT ONLY. Enabled with INDMONEY_MODE=mock.
 * Every API response carries dataSource: "mock" and the UI shows a banner. These figures are
 * invented and do not represent any real portfolio or INDmoney's actual response format.
 */
const MOCK_TOOLS: ToolInfo[] = [
  { name: 'networth_holdings', description: '[MOCK] Row-by-row holdings', inputSchema: { type: 'object' }, usedForSync: true },
  { name: 'networth_snapshot', description: '[MOCK] Net worth snapshot', inputSchema: { type: 'object' }, usedForSync: true },
];

const MOCK_HOLDINGS = {
  holdings: [
    { name: 'MOCK Nifty 50 Index Fund', asset_class: 'Mutual Funds', units: 812.4, invested_amount: 150000, current_value: 182340.5, broker: 'MOCK' },
    { name: 'MOCK Flexi Cap Fund', asset_class: 'Mutual Funds', units: 1520.11, invested_amount: 220000, current_value: 248910.2, broker: 'MOCK' },
    { name: 'MOCK Reliance Industries', symbol: 'MOCKRIL', asset_class: 'Indian Stocks', units: 40, invested_amount: 98000, current_value: 112400, broker: 'MOCK' },
    { name: 'MOCK HDFC Bank', symbol: 'MOCKHDFC', asset_class: 'Indian Stocks', units: 60, invested_amount: 102000, current_value: 95880, broker: 'MOCK' },
    { name: 'MOCK Apple Inc.', symbol: 'MOCKAAPL', asset_class: 'US Stocks', units: 5, invested_amount: 70000, current_value: 83250, broker: 'MOCK' },
    { name: 'MOCK Digital Gold', asset_class: 'Gold', units: 6.5, invested_amount: 38000, current_value: 47125, broker: 'MOCK' },
    { name: 'MOCK External Broker Stock', asset_class: 'Indian Stocks', units: 10, invested_amount: 'unknown', current_value: 15400, broker: 'MOCK External' },
  ],
};

const MOCK_SNAPSHOT = {
  mock: true,
  liabilities: {
    total: 412500,
    total_loan_balance: 380000,
    total_credit_card_due: 32500,
    loans: [{ lender: 'MOCK Bank', loan_type: 'Car Loan', current_balance: 380000 }],
    credit_cards: [{ name: 'MOCK Card', card_variant: 'Rewards', total_due: 32500, due_date: '2026-11-05' }],
  },
};

export class MockSource implements PortfolioSource {
  readonly dataSource = 'mock' as const;
  readonly serverUrl = 'mock://indmoney';
  authMethod() {
    return 'mock' as const;
  }
  async isAuthorized() {
    return true;
  }
  async startAuthorization() {
    return { authorized: true as const };
  }
  async completeAuthorization() {}
  async disconnect() {}
  async listTools() {
    return MOCK_TOOLS;
  }
  async fetchPortfolio(): Promise<PortfolioFetch> {
    return {
      tools: MOCK_TOOLS,
      calls: [
        { tool: 'networth_holdings', role: 'holdings', args: {}, payload: MOCK_HOLDINGS, error: null },
        { tool: 'networth_snapshot', role: 'snapshot', args: {}, payload: MOCK_SNAPSHOT, error: null },
      ],
      warnings: ['MOCK DATA: values are invented for UI development.'],
    };
  }
}
