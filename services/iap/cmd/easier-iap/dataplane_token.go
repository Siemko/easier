package main

import (
	"errors"
	"strings"
)

// dataPlaneTokenPrefix starts every per-environment data-plane token; its first 12 characters are its display prefix.
const dataPlaneTokenPrefix = "edp_"

// loadDataPlaneToken reads this IAP's credential for the control plane's data-plane API from EASIER_DATAPLANE_TOKEN.
// On ECS the task definition injects it from the environment's secret (easier/<env>/dataplane-token, Secrets:
// valueFrom); in local development it is a plain environment variable, or unset. Surrounding whitespace (a trailing
// newline from a secret written from a file) is dropped. describe says which token it is, for the logs: never the
// token itself.
func loadDataPlaneToken(getenv func(string) string, devMode bool, controlPlaneURL string) (token, describe string, err error) {
	token = strings.TrimSpace(getenv("EASIER_DATAPLANE_TOKEN"))
	if strings.IndexFunc(token, func(r rune) bool { return r <= ' ' || r == 0x7f }) >= 0 {
		return "", "", errors.New("EASIER_DATAPLANE_TOKEN contains whitespace or control characters")
	}
	usesControlPlane := controlPlaneURL != "" && controlPlaneURL != "none"
	switch {
	case token == "" && usesControlPlane && !devMode:
		return "", "", errors.New("EASIER_DATAPLANE_TOKEN must be set in production")
	case token == "":
		return "", "none", nil
	case strings.HasPrefix(token, dataPlaneTokenPrefix) && len(token) >= 12:
		return token, "per-environment token " + token[:12], nil
	default:
		// The shared token of the migration, or the secret's placeholder before its first token was written.
		return token, "a token that is not a per-environment token (edp_...): the deprecated shared token, or " +
			"easier/<env>/dataplane-token before scripts/ops/dataplane-token.ts --rotate wrote it", nil
	}
}
