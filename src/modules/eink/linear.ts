/** Linear issues due soon or overdue, for the e-ink dashboard (read-only). */

import { shiftDateKey } from "@/lib/date-key";

export interface DueIssue {
  identifier: string;
  title: string;
  dueDate: string;
  state: string;
  overdue: boolean;
  labels?: string[];
}

const LINEAR_URL = "https://api.linear.app/graphql";
const LOOKAHEAD_DAYS = 7;

const QUERY = `query($filter: IssueFilter) {
  viewer { assignedIssues(filter: $filter, first: 30, orderBy: updatedAt) {
    nodes { identifier title dueDate state { name } labels { nodes { name } } }
  } }
}`;

interface LinearResponse {
  data?: {
    viewer?: {
      assignedIssues?: {
        nodes: {
          identifier: string;
          title: string;
          dueDate: string | null;
          state: { name: string };
          labels?: { nodes: { name: string }[] };
        }[];
      };
    };
  };
}

export async function fetchDueIssues(
  apiKey: string,
  today: string,
  fetchImpl: typeof fetch = fetch
): Promise<DueIssue[]> {
  const res = await fetchImpl(LINEAR_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: apiKey },
    body: JSON.stringify({
      query: QUERY,
      variables: {
        filter: {
          dueDate: { lte: shiftDateKey(today, LOOKAHEAD_DAYS) },
          state: { type: { nin: ["completed", "canceled"] } },
        },
      },
    }),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`linear ${res.status}`);
  const json = (await res.json()) as LinearResponse;
  const nodes = json.data?.viewer?.assignedIssues?.nodes;
  if (!nodes) throw new Error("linear: unexpected response");
  return nodes
    .filter((n) => n.dueDate)
    .map((n) => ({
      identifier: n.identifier,
      title: n.title,
      dueDate: n.dueDate as string,
      state: n.state.name,
      overdue: (n.dueDate as string) < today,
      labels: (n.labels?.nodes ?? []).map((l) => l.name),
    }))
    .sort((a, b) => a.dueDate.localeCompare(b.dueDate));
}
