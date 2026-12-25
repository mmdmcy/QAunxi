package analyze

import "strings"

// modelRate holds Standard paid-tier API-equivalent reference rates in USD per 1M tokens.
// Rates reflect published vendor pricing snapshots as of 2026-12-25.
// Long-context fields apply only when input+cache_read tokens exceed longThreshold.
type modelRate struct {
	inputUSD      float64
	cacheReadUSD  float64
	outputUSD     float64
	longThreshold int64
	longInputUSD  float64
	longCacheUSD  float64
	longOutputUSD float64
}

func lookupModelRate(model string) (modelRate, bool) {
	m := strings.ToLower(strings.TrimSpace(model))
	if m == "" {
		return modelRate{}, false
	}
	switch {
	case strings.Contains(m, "carbon"):
		return modelRate{inputUSD: 4.00, cacheReadUSD: 0.20, outputUSD: 20.00}, true
	case strings.Contains(m, "neon"):
		return modelRate{inputUSD: 3.00, cacheReadUSD: 0.15, outputUSD: 15.00}, true
	case strings.Contains(m, "helium"), strings.Contains(m, "hydrogen"):
		return modelRate{inputUSD: 1.50, cacheReadUSD: 0.075, outputUSD: 7.50}, true
	case strings.Contains(m, "gemini-3.8-flash"), strings.Contains(m, "gemini-3.6-flash"):
		return modelRate{inputUSD: 0.75, cacheReadUSD: 0.075, outputUSD: 3.75}, true
	case strings.Contains(m, "gemini-3.1-pro"):
		return modelRate{
			inputUSD: 2.00, cacheReadUSD: 0.20, outputUSD: 12.00,
			longThreshold: 200000,
			longInputUSD: 4.00, longCacheUSD: 0.40, longOutputUSD: 18.00,
		}, true
	case strings.Contains(m, "gemini-3-flash"):
		return modelRate{inputUSD: 0.50, cacheReadUSD: 0.05, outputUSD: 3.00}, true
	case strings.Contains(m, "gemini-2.5-pro"):
		return modelRate{
			inputUSD: 1.25, cacheReadUSD: 0.125, outputUSD: 10.00,
			longThreshold: 200000,
			longInputUSD: 2.50, longCacheUSD: 0.25, longOutputUSD: 15.00,
		}, true
	case strings.Contains(m, "claude-opus"):
		if strings.Contains(m, "4-5") || strings.Contains(m, "4.5") || strings.Contains(m, "4-6") || strings.Contains(m, "4.6") {
			return modelRate{inputUSD: 5.00, cacheReadUSD: 0.50, outputUSD: 25.00}, true
		}
		return modelRate{inputUSD: 15.00, cacheReadUSD: 1.50, outputUSD: 75.00}, true
	case strings.Contains(m, "claude-sonnet"):
		return modelRate{inputUSD: 3.00, cacheReadUSD: 0.30, outputUSD: 15.00}, true
	case strings.Contains(m, "claude-haiku"):
		return modelRate{inputUSD: 1.00, cacheReadUSD: 0.10, outputUSD: 5.00}, true
	case strings.Contains(m, "gpt-5"), strings.Contains(m, "codex"):
		return modelRate{inputUSD: 2.50, cacheReadUSD: 0.25, outputUSD: 10.00}, true
	case strings.HasPrefix(m, "o3"), strings.HasPrefix(m, "o4"), strings.Contains(m, "-o3"), strings.Contains(m, "-o4"):
		return modelRate{inputUSD: 2.00, cacheReadUSD: 0.50, outputUSD: 8.00}, true
	default:
		return modelRate{}, false
	}
}

// EstimateStepCost computes API-equivalent USD cost components for one assistant step.
// noCacheUSD reflects the hypothetical cost if every cached read token were billed at the input rate.
func EstimateStepCost(model string, inputTok, cacheReadTok, outputTok int64) (uncachedUSD, cacheReadUSD, outputUSD, noCacheUSD float64, known bool) {
	rate, ok := lookupModelRate(model)
	if !ok {
		return 0, 0, 0, 0, false
	}
	inRate, crRate, outRate := rate.inputUSD, rate.cacheReadUSD, rate.outputUSD
	if rate.longThreshold > 0 && (inputTok+cacheReadTok) > rate.longThreshold {
		inRate, crRate, outRate = rate.longInputUSD, rate.longCacheUSD, rate.longOutputUSD
	}
	const perM = 1_000_000.0
	uncachedUSD = float64(inputTok) * inRate / perM
	cacheReadUSD = float64(cacheReadTok) * crRate / perM
	outputUSD = float64(outputTok) * outRate / perM
	noCacheUSD = float64(inputTok+cacheReadTok)*inRate/perM + outputUSD
	return uncachedUSD, cacheReadUSD, outputUSD, noCacheUSD, true
}
