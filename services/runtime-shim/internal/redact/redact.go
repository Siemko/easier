package redact

import (
	"encoding/base64"
	"encoding/json"
	"net/url"
	"sort"
	"strings"
)

// minSecretLen keeps short values (e.g. "1", "true") from wiping unrelated output.
const minSecretLen = 8

// Redactor scrubs registered @sensitive Varlock secret values (raw, Base64, URL- and JSON-escaped, and each line
// of multi-line values) from app stdout/stderr before it reaches CloudWatch Logs (RFC-003).
type Redactor struct {
	replacer *strings.Replacer
}

func New(secrets map[string]string) *Redactor {
	forms := map[string]string{}
	for name, val := range secrets {
		placeholder := "[REDACTED:" + name + "]"
		add := func(form string) {
			if len(form) >= minSecretLen {
				forms[form] = placeholder
			}
		}
		add(val)
		add(base64.StdEncoding.EncodeToString([]byte(val)))
		add(url.QueryEscape(val))
		if quoted, err := json.Marshal(val); err == nil {
			add(string(quoted[1 : len(quoted)-1]))
		}
		// Output is redacted line by line, so a multi-line secret (e.g. a PEM key) is matched per line too.
		if strings.ContainsAny(val, "\r\n") {
			for _, line := range strings.Split(strings.ReplaceAll(val, "\r\n", "\n"), "\n") {
				add(strings.TrimSpace(line))
			}
		}
	}
	if len(forms) == 0 {
		return &Redactor{}
	}
	// Longest first, so a value is never left partly exposed by a shorter form matching inside it.
	keys := make([]string, 0, len(forms))
	for form := range forms {
		keys = append(keys, form)
	}
	sort.Slice(keys, func(i, j int) bool {
		if len(keys[i]) != len(keys[j]) {
			return len(keys[i]) > len(keys[j])
		}
		return keys[i] < keys[j]
	})
	pairs := make([]string, 0, 2*len(keys))
	for _, form := range keys {
		pairs = append(pairs, form, forms[form])
	}
	return &Redactor{replacer: strings.NewReplacer(pairs...)}
}

func (r *Redactor) Line(input string) string {
	if r == nil || r.replacer == nil {
		return input
	}
	return r.replacer.Replace(input)
}
