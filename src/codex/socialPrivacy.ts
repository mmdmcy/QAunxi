const genericPrivateSignalPattern = /\b(internship|work placement|personal|private|secret|token|credential|bearer)\b/i;

export function hasPrivateSocialText(value: string, additionalTerms: string[] = []): boolean {
  if (genericPrivateSignalPattern.test(value)) return true;
  const normalized = value.toLowerCase();
  return additionalTerms.some((term) => {
    const candidate = term.trim().toLowerCase();
    return candidate.length > 0 && normalized.includes(candidate);
  });
}
