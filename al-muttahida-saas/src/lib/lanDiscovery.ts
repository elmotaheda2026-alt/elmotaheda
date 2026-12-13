/**
 * Fast LAN Scanner to locate active primary Al-Muttahida Backend server instances on local subnets.
 */
function isPrimaryServerHealth(data: any): boolean {
  if (!data || typeof data !== 'object') return false;
  const isBackend = data.service === 'al-muttahida-backend' || data.ok === true;
  const isNotClient = data.mode !== 'client' && data.isPrimaryServer !== false;
  const hasDbConnected = !data.database || data.database.connected === true;
  return isBackend && isNotClient && hasDbConnected;
}

export async function scanLanForServer(port = 4000, timeoutMs = 800): Promise<string | null> {
  // 0. Inside Electron, always prefer native UDP + ARP + subnet scanner
  if (typeof window !== 'undefined' && (window as any).electronAPI?.scanNetwork) {
    try {
      const discoveredIp = await (window as any).electronAPI.scanNetwork();
      if (discoveredIp) {
        return `http://${discoveredIp}:${port}`;
      }
    } catch {
      // Fall back to HTTP scan
    }
  }

  // Quick check 1: current hostname if running in browser over LAN
  if (
    typeof window !== 'undefined' &&
    window.location.hostname &&
    window.location.hostname !== 'localhost' &&
    window.location.hostname !== '127.0.0.1'
  ) {
    try {
      const res = await fetch(`http://${window.location.hostname}:${port}/health`, {
        signal: AbortSignal.timeout(500),
      });
      if (res.ok) {
        const data = await res.json().catch(() => null);
        if (isPrimaryServerHealth(data)) return `http://${window.location.hostname}:${port}`;
      }
    } catch {
      // Probe next candidate
    }
  }

  const candidateSubnets = ['192.168.1', '192.168.0', '192.168.100', '10.0.0'];
  const BATCH_SIZE = 25;

  // Probe LAN candidates in bounded concurrency batches to avoid saturating browser socket limits
  for (const subnet of candidateSubnets) {
    for (let start = 1; start <= 254; start += BATCH_SIZE) {
      const batchPromises: Array<Promise<string | null>> = [];
      const end = Math.min(254, start + BATCH_SIZE - 1);

      for (let i = start; i <= end; i++) {
        const targetIp = `${subnet}.${i}`;
        const url = `http://${targetIp}:${port}/health`;

        batchPromises.push(
          (async (): Promise<string | null> => {
            const controller = new AbortController();
            const id = setTimeout(() => controller.abort(), timeoutMs);
            try {
              const res = await fetch(url, { signal: controller.signal });
              if (res.ok) {
                const data = await res.json();
                if (isPrimaryServerHealth(data)) {
                  return `http://${targetIp}:${port}`;
                }
              }
            } catch {
              // Timeout or connection refused
            } finally {
              clearTimeout(id);
            }
            return null;
          })(),
        );
      }

      const results = await Promise.all(batchPromises);
      const found = results.find((res) => res !== null);
      if (found) {
        return found;
      }
    }
  }

  // Last resort: check localhost only after LAN scan finds nothing
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(400) });
    if (res.ok) {
      const data = await res.json().catch(() => null);
      if (isPrimaryServerHealth(data)) return `http://127.0.0.1:${port}`;
    }
  } catch {
    // No local primary server
  }

  return null;
}
