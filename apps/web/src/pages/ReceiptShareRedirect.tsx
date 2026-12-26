import { useEffect } from 'react';
import { useParams } from 'react-router-dom';

/** Send a public-site receipt share link to the API receipt page. */
export default function ReceiptShareRedirect() {
  const { id } = useParams();

  useEffect(() => {
    if (!id) return;
    const search = window.location.search || '';
    window.location.replace(`https://api.chit402.com/receipt/${encodeURIComponent(id)}${search}`);
  }, [id]);

  return (
    <div className="page docs-page">
      <div className="container" style={{ maxWidth: 640, textAlign: 'center' }}>
        <header className="page-header" style={{ maxWidth: 'none', marginLeft: 'auto', marginRight: 'auto' }}>
          <h1>Opening this receipt</h1>
          <p>The public receipt page is on api.chit402.com.</p>
        </header>
      </div>
    </div>
  );
}
