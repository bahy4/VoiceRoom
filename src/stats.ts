type Stat = {
  id: string;
  type: string;
  timestamp: number;
  kind?: string;
  mediaType?: string;
  transportId?: string;
  codecId?: string;
  mimeType?: string;
  bytesReceived?: number;
  bytesSent?: number;
  packetsReceived?: number;
  packetsLost?: number;
  fractionLost?: number;
  jitter?: number;
  selectedCandidatePairId?: string;
  localCandidateId?: string;
  remoteCandidateId?: string;
  currentRoundTripTime?: number;
  candidateType?: string;
  protocol?: string;
};

export type PeerStats = {
  connection: RTCPeerConnectionState;
  ice: RTCIceConnectionState;
  gathering: RTCIceGatheringState;
  rttMs: number | null;
  lossPackets: number | null;
  lossPercent: number | null;
  remoteLossPercent: number | null;
  jitterMs: number | null;
  inKbps: number | null;
  outKbps: number | null;
  localCandidate: string | null;
  remoteCandidate: string | null;
  protocol: string | null;
  route: 'direct' | 'relay' | 'unknown';
  codecIn: string | null;
  codecOut: string | null;
};

type Counter = { bytes: number; timestamp: number };
type Previous = Map<string, Counter>;
const candidateTypes = new Set(['host', 'srflx', 'prflx', 'relay']);

export function emptyStats(pc: RTCPeerConnection): PeerStats {
  return {
    connection: pc.connectionState, ice: pc.iceConnectionState,
    gathering: pc.iceGatheringState, rttMs: null, lossPackets: null,
    lossPercent: null, remoteLossPercent: null, jitterMs: null,
    inKbps: null, outKbps: null, localCandidate: null, remoteCandidate: null,
    protocol: null, route: 'unknown', codecIn: null, codecOut: null
  };
}

function isNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function sum(values: (number | undefined)[]) {
  const known = values.filter(isNumber);
  return known.length ? known.reduce((a, b) => a + b, 0) : null;
}

function maximum(values: (number | undefined)[]) {
  const known = values.filter(isNumber);
  return known.length ? Math.max(...known) : null;
}

function audio(stat: Stat) {
  return (stat.kind ?? stat.mediaType) === 'audio';
}

function candidate(stat?: Stat) {
  const type = stat?.candidateType;
  return type && candidateTypes.has(type) ? type : null;
}

function transportProtocol(local?: Stat, remote?: Stat) {
  const protocols = [local?.protocol, remote?.protocol].filter(
    (value): value is string => value === 'udp' || value === 'tcp'
  );
  return protocols.length ? [...new Set(protocols)].join('/') : null;
}

function bitrates(streams: Stat[], field: 'bytesReceived' | 'bytesSent',
                  previous: Previous, next: Previous) {
  const rates: number[] = [];
  for (const stream of streams) {
    const bytes = stream[field];
    if (!isNumber(bytes) || !isNumber(stream.timestamp)) continue;
    next.set(stream.id, { bytes, timestamp: stream.timestamp });
    const last = previous.get(stream.id);
    if (last && stream.timestamp > last.timestamp && bytes >= last.bytes) {
      rates.push((bytes - last.bytes) * 8 / (stream.timestamp - last.timestamp));
    }
  }
  return rates.length ? rates.reduce((a, b) => a + b, 0) : null;
}

function codec(streams: Stat[], stats: Map<string, Stat>) {
  const values = streams.map(s => stats.get(s.codecId ?? '')?.mimeType)
    .filter((name): name is string => typeof name === 'string' && /^audio\/[a-zA-Z0-9._-]+$/.test(name));
  return values.length ? [...new Set(values)].join(', ') : null;
}

export async function collectStats(pc: RTCPeerConnection, previous: Previous) {
  const report = await pc.getStats();
  const stats = new Map<string, Stat>();
  report.forEach(value => stats.set(value.id, value as Stat));
  const all = [...stats.values()];
  const inbound = all.filter(s => s.type === 'inbound-rtp' && audio(s));
  const outbound = all.filter(s => s.type === 'outbound-rtp' && audio(s));
  const remoteInbound = all.filter(s => s.type === 'remote-inbound-rtp' && audio(s));
  const mediaTransportIds = new Set([...inbound, ...outbound].map(s => s.transportId).filter(Boolean));
  const transports = all.filter(s => s.type === 'transport' && s.selectedCandidatePairId);
  const relevant = transports.filter(s => mediaTransportIds.has(s.id));
  const selected = relevant.length === 1 ? relevant[0] :
    relevant.length === 0 && transports.length === 1 ? transports[0] : undefined;
  const pair = selected?.selectedCandidatePairId ? stats.get(selected.selectedCandidatePairId) : undefined;
  const local = pair?.localCandidateId ? stats.get(pair.localCandidateId) : undefined;
  const remote = pair?.remoteCandidateId ? stats.get(pair.remoteCandidateId) : undefined;
  const localCandidate = candidate(local);
  const remoteCandidate = candidate(remote);
  const lost = sum(inbound.map(s => s.packetsLost));
  const received = sum(inbound.map(s => s.packetsReceived));
  const jitter = maximum(inbound.map(s => s.jitter));
  const remoteLoss = maximum(remoteInbound.map(s => s.fractionLost));
  const next: Previous = new Map();
  const value: PeerStats = {
    ...emptyStats(pc),
    rttMs: isNumber(pair?.currentRoundTripTime) ? pair.currentRoundTripTime * 1000 : null,
    lossPackets: lost,
    lossPercent: lost !== null && received !== null && received + Math.max(0, lost) > 0
      ? 100 * Math.max(0, lost) / (received + Math.max(0, lost)) : null,
    remoteLossPercent: remoteLoss !== null ? remoteLoss * 100 : null,
    jitterMs: jitter !== null ? jitter * 1000 : null,
    inKbps: bitrates(inbound, 'bytesReceived', previous, next),
    outKbps: bitrates(outbound, 'bytesSent', previous, next),
    localCandidate, remoteCandidate,
    protocol: transportProtocol(local, remote),
    route: localCandidate === 'relay' || remoteCandidate === 'relay' ? 'relay'
      : localCandidate && remoteCandidate ? 'direct' : 'unknown',
    codecIn: codec(inbound, stats), codecOut: codec(outbound, stats)
  };
  return { value, next };
}

export function fmt(value: number | null | undefined, digits = 1) {
  return value == null ? '—' : value.toFixed(digits);
}
