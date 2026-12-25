import { type FormEvent, useCallback, useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import {
  type AcceptInviteRequest,
  type InviteInfoResponse,
  MIN_PASSWORD_LENGTH,
} from "../../shared/api";
import { withArticle } from "../features/teams/roleText";
import { ApiError, api } from "../lib/api";
import { useAuth } from "../lib/auth";
import styles from "./pages.module.css";

export function InvitePage() {
  const { token = "" } = useParams();
  const { user, setUser, logout } = useAuth();
  const navigate = useNavigate();
  const [invite, setInvite] = useState<InviteInfoResponse | null>(null);
  const email = invite?.email ?? null;
  const [invalid, setInvalid] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  /** Why the invite couldn't be read (offline, rate limit), as opposed to a dead link. */
  const [loadError, setLoadError] = useState<string | null>(null);
  // Not percent-encoded, so the token is recognised (and redacted) in logs.
  const signIn = `/login?next=/invite/${token}`;

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      setInvite(await api.getInvite(token));
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) setInvalid(true);
      else if (err instanceof ApiError) setLoadError(err.message);
      else setLoadError("Couldn't reach the server. Check your connection.");
    }
  }, [token]);

  useEffect(() => {
    void load();
  }, [load]);

  async function accept(body?: AcceptInviteRequest) {
    setBusy(true);
    setError(null);
    try {
      const res = await api.acceptInvite(token, body);
      setUser(res.user);
      navigate("/", { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not accept invite");
      setBusy(false);
      // The email got an account meanwhile: show how to accept with it.
      if (err instanceof ApiError && err.status === 409) void load();
    }
  }

  function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    void accept({
      name: String(form.get("name") ?? ""),
      password: String(form.get("password") ?? ""),
    });
  }

  async function switchAccount() {
    setBusy(true);
    try {
      await logout();
      navigate(signIn);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not sign out");
      setBusy(false);
    }
  }

  const joinsSomething = !!(invite?.showName || invite?.teamName);
  const joins = (
    <>
      {invite?.showName && (
        <>
          {" "}
          You'll join <strong data-testid="invite-show">{invite.showName}</strong> as{" "}
          {withArticle(invite.role ?? "member")}.
        </>
      )}
      {invite?.teamName && (
        <>
          {" "}
          You'll join the team <strong data-testid="invite-team">{invite.teamName}</strong> as{" "}
          {withArticle(invite.teamRole ?? "member")}.
        </>
      )}
    </>
  );
  const problem = error && (
    <p className="error" role="alert">
      {error}
    </p>
  );

  return (
    <main className={styles.centered}>
      <div className={styles.authCard}>
        <h1>Join Cuesheet</h1>
        {invalid && (
          <>
            <p className="error" role="alert">
              This invite link is invalid or has already been used.
            </p>
            <Link to="/login">Go to sign in</Link>
          </>
        )}
        {loadError && !invite && (
          <>
            <p className="error" role="alert">
              {loadError}
            </p>
            <button type="button" onClick={() => void load()}>
              Try again
            </button>
          </>
        )}
        {!invalid && !loadError && (!invite || (invite.hasAccount && user === undefined)) && (
          <p className="muted">Checking invite…</p>
        )}
        {invite?.hasAccount && user !== undefined && (
          <div className={styles.form}>
            <p style={{ margin: 0 }}>
              <strong data-testid="invite-email">{email}</strong> already has an account.{joins}
            </p>
            {problem}
            {!user && (
              <Link to={signIn}>
                {joinsSomething ? "Sign in to accept this invite" : "Go to sign in"}
              </Link>
            )}
            {user && user.email !== email && (
              <>
                <p style={{ margin: 0 }}>You're signed in as {user.email}.</p>
                <button type="button" disabled={busy} onClick={() => void switchAccount()}>
                  Sign out and use {email}
                </button>
              </>
            )}
            {user && user.email === email && joinsSomething && (
              <button
                type="button"
                className="primary"
                disabled={busy}
                onClick={() => void accept()}
              >
                Join
              </button>
            )}
            {user && <Link to="/">Go to your shows</Link>}
          </div>
        )}
        {email && !invite?.hasAccount && (
          <form className={styles.form} onSubmit={onSubmit}>
            <p style={{ margin: 0 }}>
              Setting up the account for <strong data-testid="invite-email">{email}</strong>.{joins}
            </p>
            <label>
              Your name
              <input name="name" type="text" autoComplete="name" required />
            </label>
            <label>
              Password
              <input
                name="password"
                type="password"
                autoComplete="new-password"
                minLength={MIN_PASSWORD_LENGTH}
                required
              />
            </label>
            <span className="muted">At least {MIN_PASSWORD_LENGTH} characters.</span>
            {problem}
            <button type="submit" className="primary" disabled={busy}>
              Create account
            </button>
          </form>
        )}
      </div>
    </main>
  );
}
