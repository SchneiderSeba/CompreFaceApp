const score = value => Number.isFinite(value) && value >= 0 && value <= 1;

export function chooseAttendanceCandidate(faces, config) {
  if (!Array.isArray(faces) || faces.length !== 1) return null;
  const [face] = faces;
  const detectionProbability = face?.detectionProbability;
  if (!score(detectionProbability) || detectionProbability < config.detectionThreshold) return null;
  const candidates = face.candidates;
  if (!Array.isArray(candidates) || candidates.length < 1 || candidates.length > 2) return null;
  // Malformed or repeated candidate entries cannot establish an unambiguous identity.
  if (!candidates.every((candidate) => (
    typeof candidate?.subject === 'string' && candidate.subject.trim().length > 0
    && candidate.subject.length <= 512 && score(candidate.similarity)
  ))) return null;
  const [best, second] = [...candidates].sort((a, b) => b.similarity - a.similarity);
  if (best.similarity < config.similarityThreshold) return null;
  if (second && (second.subject === best.subject || best.similarity - second.similarity < config.ambiguityMargin)) return null;
  return { subject: best.subject, similarity: best.similarity, detectionProbability };
}

