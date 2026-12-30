// All timestamps are UTC milliseconds. Decimal quantities are strings; sizes are signed.
export type Network = "mainnet" | "testnet";
export interface Wallet { id: string; name: string; address: string; signer: string }
export interface Config {
  leader: string;
  mode: "sync" | "new";
  ratio: string;
  maxNotional: string;
  maxLeverage: number;
  slippage: string; // 0.01 = 1%
}
export type Command = "start" | "pause" | "resume" | "stop" | "close";
export type Status = "stopped" | "running" | "paused" | "closing";
export interface Comparison {
  coin: string; leader: string; target: string; actual: string; delta: string; locked: boolean; capped: boolean
}
export interface PublicTask extends Config {
  pendingBaseline?: boolean;
  walletId: string; status: Status; comparison: Comparison[]; updatedAt: number;
}
export interface Task extends PublicTask {
  managed: string[]; locked: string[]; initialized: boolean;
  guards: Record<string,{before:string;expected:string;at:number;cloid:string}>;
  retries: Record<string,{count:number;until:number;reduceOnly?:boolean}>;
}
export interface Execution {
  walletId: string; time: number; source: "fill" | "timer" | "config" | "startup" | "stop";
  coin: string; before: string; target: string; side: "buy" | "sell" | null;
  size: string; result: "filled" | "partial" | "failed" | "skipped"; reason: string;
  latency: number | null; cloid?: string; reduceOnly?: boolean;
}
export interface Position {
  coin: string; size: string; entry: string; mark: string; notional: string; pnl: string;
  leverage: number; cross: boolean; liquidation: string | null;
}
export interface State {
  positions: Position[]; value: string; withdrawable: string; margin: string;
}
export interface OpenOrder { coin: string; side: "buy"|"sell"; price: string; size: string; time: number }
export interface Fill extends OpenOrder { fee: string; pnl: string; feeToken?: string; dir?: string }
export interface Dashboard extends State { usdc: string; orders: OpenOrder[]; fills: Fill[]; updatedAt: number }
export interface Overview {
  network: Network; wallets: (Wallet & { task: PublicTask | null })[];
}
export interface Market { coin: string; asset: number; szDecimals: number; mark: string; mid: string; maxLeverage: number }
export interface Signer { address: string; privateKey: string }
export interface Order {
  asset: number; buy: boolean; size: string; price: string; reduceOnly: boolean; cloid: string;
}
export interface Exchange {
  state(address: string): Promise<State>;
  markets(): Promise<Record<string,Market>>;
  dashboard(address: string): Promise<Dashboard>;
  watch(address: string, onFill: (coin:string, time:number)=>void): ()=>void;
  leverage(signer: Signer, asset:number, leverage:number, cross:boolean): Promise<void>;
  order(signer: Signer, order: Order): Promise<{ filled: string; error?: string }>;
  close(): void;
}
export interface Store {
  wallets(): Wallet[];
  wallet(id:string): Wallet;
  signer(id:string): Signer;
  tasks(): Task[];
  task(id:string): Task | null;
  save(task:Task): void;
  log(entry:Execution): void;
}
