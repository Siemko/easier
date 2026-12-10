package redact

import (
	"bytes"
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
	// forms are the matched strings, longest first.
	forms []string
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
	return &Redactor{replacer: strings.NewReplacer(pairs...), forms: keys}
}

// MaxLen is the length of the longest string redacted (0 when nothing is).
func (r *Redactor) MaxLen() int {
	if r == nil || len(r.forms) == 0 {
		return 0
	}
	return len(r.forms[0])
}

// SafeCut returns the smallest position >= pos where text can be split without cutting through an occurrence of any
// redacted string, so redacting each part separately redacts everything the whole would have.
func (r *Redactor) SafeCut(text []byte, pos int) int {
	if r == nil {
		return pos
	}
	for moved := true; moved; {
		moved = false
		for _, form := range r.forms {
			for start := max(0, pos-len(form)+1); start < pos; start++ {
				if bytes.HasPrefix(text[start:], []byte(form)) {
					pos = start + len(form)
					moved = true
					break
				}
			}
		}
	}
	return pos
}

func (r *Redactor) Line(input string) string {
	if r == nil || r.replacer == nil {
		return input
	}
	return r.replacer.Replace(input)
}
