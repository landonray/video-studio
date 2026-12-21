import { useCallback, useEffect, useState } from 'react';
import { Link, Navigate, NavLink, Route, Routes, useLocation } from 'react-router-dom';
import type { MeResponse } from '../../shared/types';
import { api } from './api';
import { IconBrand, IconGallery, IconHelp, IconPlus, IconSignOut, IconVideos, LogoMark } from './components/icons';
import { Avatar } from './components/kinds';
import { NewVideoDialog } from './components/NewVideoDialog';
import { BrandPage } from './pages/BrandPage';
import { BrandsPage } from './pages/BrandsPage';
import { GalleryPage } from './pages/GalleryPage';
import { NewBrandPage } from './pages/NewBrandPage';
import { HelpPage } from './pages/HelpPage';
import { NewExplainerPage } from './pages/NewExplainerPage';
import { NewNarratedSlidesPage } from './pages/NewNarratedSlidesPage';
import { NewShortsPage } from './pages/NewShortsPage';
import { RequestPage } from './pages/RequestPage';
import { VideosPage } from './pages/VideosPage';

export function App() {
  const [me, setMe] = useState<MeResponse | null>(null);
  const [loadError, setLoadError] = useState(false);

  const refresh = useCallback(() => {
    api
      .me()
      .then((m) => {
        setMe(m);
        setLoadError(false);
      })
      .catch(() => setLoadError(true));
  }, []);

  useEffect(() => {
    refresh();
    window.addEventListener('vs:auth-changed', refresh);
    return () => window.removeEventListener('vs:auth-changed', refresh);
  }, [refresh]);

  if (loadError) return <CenteredCard title="Video Studio">Can't reach the server right now. Try again in a minute.</CenteredCard>;
  if (!me) return <div className="loading">Loading…</div>;
  if (me.state === 'signed_out') return <SignIn me={me} />;
  // Cloudflare Access signs people out on its own page; the dev login ends its session here.
  const signOut = (url: string | null) => (url ? window.location.assign(url) : void api.logout().then(refresh));

  return <Shell user={me.user} onSignOut={() => signOut(me.signOutUrl)} />;
}

function Shell({ user, onSignOut }: { user: { name: string | null; email: string }; onSignOut: () => void }) {
  const [choosing, setChoosing] = useState(false);
  const { pathname } = useLocation();
  useEffect(() => setChoosing(false), [pathname]);
  // A request page belongs to Videos in the navigation.
  const videosActive = pathname === '/' || pathname.startsWith('/requests/');

  return (
    <div className="shell">
      <aside className="sidebar">
        <Link to="/" className="brand">
          <LogoMark size={30} />
          <span>Video Studio</span>
        </Link>
        <button type="button" className="button primary new-video" onClick={() => setChoosing(true)}>
          <IconPlus size={18} />
          New video
        </button>
        <nav className="nav" aria-label="Main">
          <Link to="/" className={videosActive ? 'active' : undefined} aria-current={videosActive ? 'page' : undefined}>
            <IconVideos />
            <span>Videos</span>
          </Link>
          <NavLink to="/gallery">
            <IconGallery />
            <span>Gallery</span>
          </NavLink>
          <NavLink to="/brands">
            <IconBrand />
            <span>Brands</span>
          </NavLink>
          <NavLink to="/help">
            <IconHelp />
            <span>Help</span>
          </NavLink>
        </nav>
        <div className="who">
          <Avatar person={user} size={30} />
          <span className="who-email" title={user.email}>
            {user.name ?? user.email}
          </span>
          <button type="button" className="sign-out" onClick={onSignOut}>
            <IconSignOut size={17} />
            <span>Sign out</span>
          </button>
        </div>
      </aside>
      <main className="main">
        <Routes>
          <Route path="/" element={<VideosPage />} />
          <Route path="/new/explainer" element={<NewExplainerPage />} />
          <Route path="/new/shorts" element={<NewShortsPage />} />
          <Route path="/new/narrated-slides" element={<NewNarratedSlidesPage />} />
          <Route path="/gallery" element={<GalleryPage />} />
          <Route path="/help" element={<HelpPage />} />
          <Route path="/brands" element={<BrandsPage />} />
          <Route path="/brands/new" element={<NewBrandPage />} />
          <Route path="/brands/:slug" element={<BrandPage />} />
          <Route path="/requests/:id" element={<RequestPage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </main>
      <NewVideoDialog open={choosing} onClose={() => setChoosing(false)} />
    </div>
  );
}

function CenteredCard({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="centered">
      <div className="card narrow">
        <div className="centered-mark">
          <LogoMark size={40} />
        </div>
        <h1>{title}</h1>
        {children}
      </div>
    </div>
  );
}

function SignIn({ me }: { me: Extract<MeResponse, { state: 'signed_out' }> }) {
  return (
    <CenteredCard title="Video Studio">
      <p>Ask for explainer videos, webinar shorts and narrated slide decks, approve them and download the results.</p>
      <p>
        Open Video Studio at your team's address. Cloudflare Access asks you to sign in with your work email
        first.
      </p>
      {me.devLogin && (
        <p>
          <a className="button" href="/auth/dev-login">
            Dev sign-in
          </a>
        </p>
      )}
    </CenteredCard>
  );
}
