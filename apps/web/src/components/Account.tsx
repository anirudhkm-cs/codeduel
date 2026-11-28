import { Link } from "react-router-dom";
import { api, signInUrl } from "../api";
import { useMe } from "../useMe";

/** The top bar's account area: "Sign in with GitHub", or your avatar, login and "Sign out". */
export function Account() {
  const { user, loading, refresh } = useMe();

  async function signOut() {
    try {
      await api.logout();
    } finally {
      await refresh(); // the server cleared the cookie, so this comes back 401 → guest
    }
  }

  if (loading) return null; // otherwise "Sign in" flashes for signed-in users
  if (!user) return <a href={signInUrl}>Sign in with GitHub</a>; // plain <a>: it leaves the SPA

  return (
    <span className="account">
      <Link to={`/u/${user.login}`} className="account-link">
        {user.avatarUrl && <img src={user.avatarUrl} alt="" className="avatar" width={24} height={24} />}
        {user.login}
      </Link>
      <button type="button" className="ghost" onClick={signOut}>Sign out</button>
    </span>
  );
}
