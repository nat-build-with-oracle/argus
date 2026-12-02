export interface Session {
  oracle: string;
  machine: string;
  model: string;
  session_id: string;
  session_name: string;
  short_dir: string;
  repo_owner: string;
  repo_name: string;
  cost_usd: number;
  duration_ms: number;
  api_duration_ms: number;
  lines_added: number;
  lines_removed: number;
  context_used_pct: number;
  context_remaining_pct: number;
  context_window_size: number;
  rate_5h_pct: number;
  rate_7d_pct: number;
  effort: string;
  version: string;
  federation: string;
  branch: string;
  branch_dirty: boolean | number;
  fast_mode: boolean | number;
  over_200k: boolean | number;
  published_at: number;
  timestamp: number;
  project?: string;
  type?: string;
}

export interface Stats {
  totals: { sessions: number; oracles: number; machines: number; data_points: number; total_cost: number; earliest_at: number; latest_at: number };
  oracles: OracleStats[];
}

export interface AccountUsage {
  account: string;
  rate_5h_pct: number;
  rate_5h_resets_at: number; // epoch ms; 5h window END
  rate_7d_pct: number;
  rate_7d_resets_at: number; // epoch ms; 7d window END
  last_seen: number;
  model: string;
}

export interface AccountVelocity {
  account: string;
  cur_7d: number;
  sustainable_per_day: number; // 14.3
  accelerating: boolean;
  burns: Record<string, { rate: number; days: number; clipped: boolean; samples?: number } | null>; // keys: 1d,3d,7d
}

export interface OracleStats {
  oracle: string;
  machine: string;
  model: string;
  data_points: number;
  sessions: number;
  max_cost: number;
  max_context_pct: number;
  max_rate_5h: number;
  max_rate_7d: number;
  max_lines_added: number;
  last_seen: number;
}
