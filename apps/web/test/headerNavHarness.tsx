import { useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import Layout from '../src/components/Layout';
import { resetHostConfig, setHostConfigForTest } from '../src/hostConfig';
import '../src/index.css';

declare global {
  interface Window {
    __headerNavGo?: (to: string) => void;
  }
}

const brand = new URLSearchParams(window.location.search).get('brand') === 'chit' ? 'chit' : 'xfuel';
resetHostConfig();
setHostConfigForTest(brand);

function Shell() {
  const navigate = useNavigate();
  useEffect(() => {
    window.__headerNavGo = (to: string) => navigate(to);
  }, [navigate]);

  return (
    <Routes>
      <Route element={<Layout />}>
        <Route path="/" element={<div data-page="home">Home page</div>} />
        <Route path="/pricing" element={<div data-page="pricing">Pricing page</div>} />
        <Route path="/docs" element={<div data-page="docs">Docs page</div>} />
        <Route path="/book" element={<div data-page="book">Book page</div>} />
        <Route path="/check" element={<div data-page="check">Check page</div>} />
        <Route path="*" element={<div data-page="other">Other page</div>} />
      </Route>
    </Routes>
  );
}

createRoot(document.getElementById('root')!).render(
  <MemoryRouter initialEntries={['/']}>
    <Shell />
  </MemoryRouter>,
);
