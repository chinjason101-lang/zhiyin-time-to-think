import { bindManifest } from '../l0.mjs';
import { admitTrack } from '../caption-track.mjs';
import { analysisRanges, selectedEvidence } from './scope.mjs';

// The platform adapter supplies track provenance independently of the caption body.
export function captionDecision({ owner, media, language, track }) {
  const rejected = { status: 'needs-audio' };
  const wanted = typeof language === 'string' ? language.trim().toLowerCase() : '';
  const offered = typeof track?.language === 'string' ? track.language.trim().toLowerCase() : '';
  const sameLanguage = wanted && (offered === wanted || (!wanted.includes('-') && offered.startsWith(wanted + '-')));
  if (!track || track.platform !== media.platform || track.objectId !== media.id || track.edition !== media.version ||
      typeof track.id !== 'string' || !track.id.trim() || !sameLanguage) return rejected;
  try {
    const admitted = admitTrack({ owner, media, kind: track.kind, original: track.original, verifiedTail: track.verifiedTail });
    if (!admitted.manifest) return rejected;
    return { status: 'ready', manifest: admitted.manifest, original: track.original, repair: admitted.repair,
      provenance: { id: track.id, kind: track.kind, platform: track.platform, objectId: track.objectId,
        edition: track.edition, language: track.language, sha256: admitted.manifest.source.sha256 } };
  } catch { return rejected; }
}

export async function chooseAudio({ owner, media, language, requested, signal, existing, captions, saveCaption, acquire }) {
  signal.throwIfAborted();
  const ranges = analysisRanges(media.samples, requested);
  const cached = await existing?.();
  if (cached?.closed && cached.manifest.media.sha256 === media.sha256 &&
      cached.manifest.media.version === media.version && cached.manifest.media.samples === media.samples) {
    bindManifest(cached.manifest, owner);
    let selection;
    try { selection = selectedEvidence(cached.manifest, owner, ranges); }
    catch { /* A gap inside this selection requires evidence from another source. */ }
    if (selection) return { ...cached, ranges, route: 'verified-l0' };
  }
  const tracks = await captions?.() ?? [];
  const ordered = [...tracks].sort((a, b) => Number(b?.kind === 'author-subtitle') - Number(a?.kind === 'author-subtitle'));
  const authorLanguages = new Set(tracks.filter(track => track?.kind === 'author-subtitle' &&
    typeof track.language === 'string' && track.platform === media.platform && track.objectId === media.id &&
    track.edition === media.version).map(track => track.language.trim().toLowerCase()).filter(Boolean));
  const inferredLanguage = authorLanguages.size === 1 ? authorLanguages.values().next().value : undefined;
  for (const track of ordered) {
    signal.throwIfAborted();
    const wanted = language ?? (track?.kind === 'author-subtitle' ? inferredLanguage : undefined);
    const result = captionDecision({ owner, media, language: wanted, track });
    if (result.status === 'ready') {
      const captionArtifact = await saveCaption({ original: result.original, provenance: result.provenance, repair: result.repair });
      signal.throwIfAborted();
      return { ...result, closed: true, route: 'caption', ranges, captionArtifact };
    }
  }
  signal.throwIfAborted();
  return acquire({ ranges, signal });
}
