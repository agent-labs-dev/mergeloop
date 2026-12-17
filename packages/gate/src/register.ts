// Which hosts a container's requests are intercepted for, by its role: one registration per host
// its rows name, each with the props the platform binds to it. A host no row of the container's
// names is not registered, so its requests never reach the gate, nor anywhere else: the container
// has no other way out.
import { type Props, type Row, rowsFor } from "./rows.ts";

/** One intercept: the host, how it is reached, and the props the gate is handed with each request. */
export interface Registration {
  readonly host: string;
  readonly scheme: "https:" | "http:";
  readonly props: Props;
}

/** The most intercepts the platform takes for one container. */
export const MAX_REGISTRATIONS = 128;

/** The registrations of a container whose props, but for the host, are `base`. */
export const registrations = (
  base: Omit<Props, "host">,
  rows: ReadonlyArray<Row> = rowsFor({ ...base, host: "" }),
): ReadonlyArray<Registration> => {
  const out = new Map<string, Registration>();
  for (const row of rows)
    for (const host of row.hosts) {
      const was = out.get(host);
      // A host is reached one way: the table never names one under two schemes.
      if (was !== undefined && was.scheme !== row.scheme)
        throw new Error(`${host} is named under two schemes`);
      out.set(host, { host, scheme: row.scheme, props: { ...base, host } });
    }
  if (out.size > MAX_REGISTRATIONS)
    throw new Error(`${out.size} hosts, past the platform's ${MAX_REGISTRATIONS}`);
  return [...out.values()];
};
