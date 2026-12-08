import { useEffect, useRef } from 'react';

/**
 * Subscribe to a Server-Sent Events endpoint. EventSource reconnects
 * automatically; the session cookie is sent because the API is same-origin.
 */
export function useEventStream<T>(path: string | null, onEvent: (event: T) => void) {
  const handler = useRef(onEvent);
  handler.current = onEvent;
  useEffect(() => {
    if (!path) return;
    const es = new EventSource(`/api${path}`, { withCredentials: true });
    es.onmessage = (msg) => {
      try {
        handler.current(JSON.parse(msg.data) as T);
      } catch {
        /* ignore malformed frames */
      }
    };
    return () => es.close();
  }, [path]);
}
