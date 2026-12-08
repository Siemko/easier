package crypto

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ed25519"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"time"
)

type SessionClaims struct {
	UserID      string `json:"uid"`
	Email       string `json:"eml"`
	DisplayName string `json:"nam"`
	OrgDomain   string `json:"org"`
	AppID       string `json:"aid"`
	SessionVer  int64  `json:"sver"`
	IssuedAt    int64  `json:"iat"`
	ExpiresAt   int64  `json:"exp"`
}

type Keyring struct {
	masterKey []byte
	jwtPriv   ed25519.PrivateKey
	jwtPub    ed25519.PublicKey
	keyID     string
}

func NewKeyring(masterSecret string) (*Keyring, error) {
	sum := sha256.Sum256([]byte(masterSecret))
	seed := sha256.Sum256([]byte("ed25519:" + masterSecret))
	priv := ed25519.NewKeyFromSeed(seed[:])
	pub := priv.Public().(ed25519.PublicKey)
	return &Keyring{
		masterKey: sum[:],
		jwtPriv:   priv,
		jwtPub:    pub,
		keyID:     "env-k1",
	}, nil
}

func (k *Keyring) appKey(appID string) []byte {
	mac := hmac.New(sha256.New, k.masterKey)
	mac.Write([]byte("sess:" + appID))
	return mac.Sum(nil)
}

func (k *Keyring) SealSession(claims SessionClaims) (string, error) {
	key := k.appKey(claims.AppID)
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return "", err
	}
	plain, err := json.Marshal(claims)
	if err != nil {
		return "", err
	}
	aad := []byte("easier-app:" + claims.AppID)
	sealed := gcm.Seal(nonce, nonce, plain, aad)
	return base64.RawURLEncoding.EncodeToString(sealed), nil
}

func (k *Keyring) OpenSession(appID, token string) (*SessionClaims, error) {
	raw, err := base64.RawURLEncoding.DecodeString(token)
	if err != nil {
		return nil, err
	}
	key := k.appKey(appID)
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	ns := gcm.NonceSize()
	if len(raw) <= ns {
		return nil, errors.New("ciphertext too short")
	}
	aad := []byte("easier-app:" + appID)
	plain, err := gcm.Open(nil, raw[:ns], raw[ns:], aad)
	if err != nil {
		return nil, err
	}
	var claims SessionClaims
	if err := json.Unmarshal(plain, &claims); err != nil {
		return nil, err
	}
	if claims.AppID != appID {
		return nil, errors.New("app_id mismatch")
	}
	if time.Now().Unix() > claims.ExpiresAt {
		return nil, errors.New("session expired")
	}
	return &claims, nil
}

func (k *Keyring) SignAssertionJWT(envID, appID, userID, email, role string) (string, error) {
	headerBytes, _ := json.Marshal(map[string]string{
		"alg": "EdDSA",
		"typ": "JWT",
		"kid": k.keyID,
	})
	now := time.Now().Unix()
	payloadBytes, _ := json.Marshal(map[string]any{
		"iss":   "easier:" + envID,
		"aud":   appID,
		"sub":   userID,
		"email": email,
		"role":  role,
		"iat":   now,
		"exp":   now + 60,
	})
	signingInput := base64.RawURLEncoding.EncodeToString(headerBytes) + "." + base64.RawURLEncoding.EncodeToString(payloadBytes)
	sig := ed25519.Sign(k.jwtPriv, []byte(signingInput))
	return signingInput + "." + base64.RawURLEncoding.EncodeToString(sig), nil
}

func (k *Keyring) PublicKey() ed25519.PublicKey {
	return k.jwtPub
}

func (k *Keyring) JWKS() map[string]any {
	return map[string]any{
		"keys": []map[string]string{
			{
				"kty": "OKP",
				"crv": "Ed25519",
				"kid": k.keyID,
				"use": "sig",
				"alg": "EdDSA",
				"x":   base64.RawURLEncoding.EncodeToString(k.jwtPub),
			},
		},
	}
}
