import { Banner, Button, Card, EmptyState, PageHeader, Table } from "../ui/components.js";
import { renderDocument } from "../ui/document.js";
import { Shell } from "../ui/shell.js";

export type LoginsView = {
  logins: { host: string; username: string; createdAt: string }[];
  vaultFile: string;
  vaultKeyFile: string;
  error?: string;
};

export function renderLogins(view: LoginsView): string {
  return renderDocument(
    <Shell title="Logins" active="logins">
      <PageHeader title="Logins" />
      <div class="space-y-5">
        {view.error ? <Banner tone="error">{view.error}</Banner> : null}
        <p class="text-sm text-muted">
          Accounts the tool created on career sites. Passwords are stored encrypted and are only shown when you press Reveal.
        </p>
        {view.logins.length ? (
          <Table head={["Site", "Username", "Created", <span class="sr-only">Actions</span>]}>
            {view.logins.map((l) => (
              <tr>
                <td class="font-medium text-white">{l.host}</td>
                <td>{l.username}</td>
                <td class="whitespace-nowrap text-muted">{l.createdAt}</td>
                <td class="text-right">
                  <form method="post" action="/logins/reveal">
                    <input type="hidden" name="host" value={l.host} />
                    <Button variant="secondary" type="submit" icon="eye">
                      Reveal
                    </Button>
                  </form>
                </td>
              </tr>
            ))}
          </Table>
        ) : (
          <EmptyState icon="logins" title="No logins saved yet." />
        )}
        <p class="hint text-xs leading-relaxed text-muted">
          Stored in <code class="rounded bg-raised px-1.5 py-0.5 text-text">{view.vaultFile}</code>. The key that opens it is{" "}
          <code class="rounded bg-raised px-1.5 py-0.5 text-text">{view.vaultKeyFile}</code>. Keep both private, and back them up
          together.
        </p>
      </div>
    </Shell>,
  );
}

/** Shown once, as the direct answer to the Reveal POST. The password is never put in a URL. */
export function renderReveal(view: { host: string; username: string; password: string }): string {
  return renderDocument(
    <Shell title="Login" active="logins">
      <PageHeader title={`Login for ${view.host}`} />
      <div class="max-w-xl space-y-5">
        <Card>
          <dl class="grid grid-cols-[auto_1fr] gap-x-6 gap-y-3 text-sm">
            <dt class="font-medium text-muted">Username</dt>
            <dd class="min-w-0 break-all text-text">{view.username}</dd>
            <dt class="font-medium text-muted">Password</dt>
            <dd class="min-w-0 break-all">
              <code class="rounded bg-raised px-1.5 py-0.5 text-accent">{view.password}</code>
            </dd>
          </dl>
        </Card>
        <p class="hint text-xs leading-relaxed text-muted">
          This page is not saved by your browser. Go back to{" "}
          <a href="/logins" class="text-accent underline-offset-2 hover:underline">
            Logins
          </a>{" "}
          to hide it again.
        </p>
      </div>
    </Shell>,
  );
}
