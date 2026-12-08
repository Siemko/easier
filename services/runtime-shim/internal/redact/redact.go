package redact

import (
	"encoding/base64"
	"net/url"
	"strings"
)

// Redactor scrubs registered @sensitive Varlock secret values (plus Base64 and
// URL-encoded variants) from app stdout/stderr before writing to CloudWatch Logs (RFC-003).
type Redactor struct {
	replacer *strings.Replacer
}

func New(secrets map[string]string) *Redactor {
	var pairs []string
	for name, val := range secrets {
		if len(val) < 8 {
			continue
		}
		placeholder := "[REDACTED:" + name + "]"
		pairs = append(pairs, val, placeholder)

		b64 := base64.StdEncoding.EncodeToString([]byte(val))
		if b64 != val {
			pairs = append(pairs, b64, placeholder)
		}

		escaped := url.QueryEscape(val)
		if escaped != val {
			pairs = append(pairs, escaped, placeholder)
		}
	}
	if len(pairs) == 0 {
		return &Redactor{}
	}
	return &Redactor{replacer: strings.NewReplacer(pairs...)}
}

func (r *Redactor) Line(input string) string {
	if r == nil || r.replacer == nil {
		return input
	}
	return r.replacer.Replace(input)
}
