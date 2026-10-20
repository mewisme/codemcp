package secretstore

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
)

const (
	secretEnvelopeVersion = 1
	secretAlgorithm       = "AES-256-GCM"
	masterKeyName         = ".master.key"
	masterKeySize         = 32
	maxSecretEnvelopeSize = 1 << 20
)

var syncMasterKeyDirectory = syncMasterKeyDirectories

type secretEnvelope struct {
	Version    int    `json:"version"`
	Algorithm  string `json:"algorithm"`
	KeyID      string `json:"key_id"`
	Nonce      string `json:"nonce"`
	Ciphertext string `json:"ciphertext"`
}

func (b *fileBackend) seal(plaintext []byte, keyID string) ([]byte, error) {
	key, err := b.masterKey()
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return nil, err
	}
	ciphertext := gcm.Seal(nil, nonce, plaintext, secretAAD(keyID))
	envelope := secretEnvelope{
		Version:    secretEnvelopeVersion,
		Algorithm:  secretAlgorithm,
		KeyID:      keyID,
		Nonce:      base64.RawStdEncoding.EncodeToString(nonce),
		Ciphertext: base64.RawStdEncoding.EncodeToString(ciphertext),
	}
	data, err := json.MarshalIndent(envelope, "", "  ")
	if err != nil {
		return nil, err
	}
	data = append(data, '\n')
	if len(data) > maxSecretEnvelopeSize {
		return nil, errors.New("encrypted secret envelope exceeds size limit")
	}
	return data, nil
}

func (b *fileBackend) open(data []byte, keyID string) ([]byte, error) {
	key, err := b.masterKeyForRead()
	if err != nil {
		return nil, err
	}
	return openSecretWithKey(data, keyID, key)
}

func openSecretWithKey(data []byte, keyID string, key []byte) ([]byte, error) {
	envelope, err := decodeSecretEnvelope(data)
	if err != nil {
		return nil, err
	}
	if envelope.KeyID != keyID {
		return nil, errors.New("encrypted secret envelope key id does not match its path")
	}
	nonce, err := base64.RawStdEncoding.DecodeString(envelope.Nonce)
	if err != nil {
		return nil, fmt.Errorf("decode encrypted secret nonce: %w", err)
	}
	ciphertext, err := base64.RawStdEncoding.DecodeString(envelope.Ciphertext)
	if err != nil {
		return nil, fmt.Errorf("decode encrypted secret ciphertext: %w", err)
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	if len(nonce) != gcm.NonceSize() {
		return nil, fmt.Errorf("encrypted secret nonce has invalid length %d", len(nonce))
	}
	if len(ciphertext) < gcm.Overhead() {
		return nil, errors.New("encrypted secret ciphertext is truncated")
	}
	plaintext, err := gcm.Open(nil, nonce, ciphertext, secretAAD(keyID))
	if err != nil {
		return nil, fmt.Errorf("decrypt secret: %w", err)
	}
	return plaintext, nil
}

func decodeSecretEnvelope(data []byte) (secretEnvelope, error) {
	if len(data) == 0 || len(data) > maxSecretEnvelopeSize {
		return secretEnvelope{}, errors.New("encrypted secret envelope has invalid size")
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	var envelope secretEnvelope
	if err := decoder.Decode(&envelope); err != nil {
		return secretEnvelope{}, fmt.Errorf("decode encrypted secret envelope: %w", err)
	}
	var extra any
	if err := decoder.Decode(&extra); !errors.Is(err, io.EOF) {
		if err == nil {
			return secretEnvelope{}, errors.New("encrypted secret envelope contains multiple JSON values")
		}
		return secretEnvelope{}, fmt.Errorf("decode encrypted secret envelope trailing data: %w", err)
	}
	if envelope.Version != secretEnvelopeVersion {
		return secretEnvelope{}, fmt.Errorf("unsupported encrypted secret envelope version: %d", envelope.Version)
	}
	if envelope.Algorithm != secretAlgorithm {
		return secretEnvelope{}, fmt.Errorf("unsupported encrypted secret algorithm: %q", envelope.Algorithm)
	}
	if envelope.KeyID == "" || envelope.Nonce == "" || envelope.Ciphertext == "" {
		return secretEnvelope{}, errors.New("encrypted secret envelope is incomplete")
	}
	return envelope, nil
}

func secretAAD(keyID string) []byte {
	return []byte(fmt.Sprintf("codemcp-secret-envelope-v%d\x00%s", secretEnvelopeVersion, keyID))
}

func (b *fileBackend) masterKey() ([]byte, error) {
	return b.masterKeyWithSync(true)
}

func (b *fileBackend) masterKeyForRead() ([]byte, error) {
	return b.masterKeyWithSync(false)
}

func (b *fileBackend) masterKeyWithSync(requireSync bool) ([]byte, error) {
	b.keyMu.Lock()
	defer b.keyMu.Unlock()
	root, err := b.openConfigRoot(requireSync)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	dir := filepath.Join("state", "secrets")
	if err := ensureSecretDirectory(root, requireSync); err != nil {
		return nil, err
	}
	path := filepath.Join(dir, masterKeyName)
	data, err := readMasterKey(root, path)
	if err == nil {
		if len(b.key) == masterKeySize && !bytes.Equal(b.key, data) {
			return nil, errors.New("master key changed after initialization; refusing to use a different key")
		}
		if requireSync {
			if err := syncMasterKeyDirectory(root, dir); err != nil {
				return nil, fmt.Errorf("sync master key directory: %w", err)
			}
			if err := ensureSecretDirectory(root, false); err != nil {
				return nil, fmt.Errorf("verify master key directory after sync: %w", err)
			}
			confirmed, err := readMasterKey(root, path)
			if err != nil || !bytes.Equal(data, confirmed) {
				return nil, fmt.Errorf("master key changed while syncing directory: %w", errors.Join(err, errors.New("master key identity must remain unchanged")))
			}
		}
		if len(b.key) == 0 {
			if err := verifyStoredSecretsWithKey(root, dir, data); err != nil {
				return nil, fmt.Errorf("verify master key against existing secrets: %w", err)
			}
		}
		b.key = data
		return b.key, nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	if !requireSync {
		return nil, fmt.Errorf("master key missing: %w", os.ErrNotExist)
	}
	if len(b.key) == masterKeySize {
		return nil, errors.New("master key disappeared after initialization; refusing to replace it")
	}
	if err := ensureNoEncryptedSecretsWithoutMasterKey(root, dir); err != nil {
		return nil, err
	}
	key := make([]byte, masterKeySize)
	if _, err := rand.Read(key); err != nil {
		return nil, err
	}
	data, err = publishMasterKey(root, dir, path, key)
	if err != nil {
		return nil, err
	}
	b.key = data
	return b.key, nil
}

func verifyStoredSecretsWithKey(root *os.Root, dir string, key []byte) error {
	directory, err := root.Open(dir)
	if err != nil {
		return err
	}
	defer directory.Close()
	for {
		entries, readErr := directory.ReadDir(128)
		if readErr != nil && !errors.Is(readErr, io.EOF) {
			return readErr
		}
		for _, entry := range entries {
			name := entry.Name()
			if !strings.HasSuffix(name, ".json") && !strings.HasSuffix(name, ".secret") {
				continue
			}
			data, err := readRootedSecretFile(root, filepath.Join(dir, name), maxSecretEnvelopeSize)
			if err != nil {
				return fmt.Errorf("read existing secret %q: %w", name, err)
			}
			if strings.HasSuffix(name, ".json") {
				if _, err := openSecretWithKey(data, strings.TrimSuffix(name, ".json"), key); err != nil {
					return fmt.Errorf("decrypt existing secret %q: %w", name, err)
				}
				continue
			}
			raw := bytes.TrimSpace(data)
			if !bytes.HasPrefix(raw, []byte(legacyEncryptedPrefix)) {
				continue
			}
			payload, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(string(raw), legacyEncryptedPrefix))
			if err != nil {
				return fmt.Errorf("decode legacy encrypted secret %q: %w", name, err)
			}
			block, err := aes.NewCipher(key)
			if err != nil {
				return err
			}
			gcm, err := cipher.NewGCM(block)
			if err != nil {
				return err
			}
			if len(payload) < gcm.NonceSize()+gcm.Overhead() {
				return fmt.Errorf("legacy encrypted secret %q is truncated", name)
			}
			if _, err := gcm.Open(nil, payload[:gcm.NonceSize()], payload[gcm.NonceSize():], nil); err != nil {
				return fmt.Errorf("decrypt legacy encrypted secret %q: %w", name, err)
			}
		}
		if errors.Is(readErr, io.EOF) {
			return nil
		}
	}
}

func ensureNoEncryptedSecretsWithoutMasterKey(root *os.Root, dir string) error {
	directory, err := root.Open(dir)
	if err != nil {
		return fmt.Errorf("inspect secret directory before creating master key: %w", err)
	}
	defer directory.Close()
	for {
		entries, readErr := directory.ReadDir(128)
		if readErr != nil && !errors.Is(readErr, io.EOF) {
			return fmt.Errorf("inspect secret directory before creating master key: %w", readErr)
		}
		for _, entry := range entries {
			name := entry.Name()
			if strings.HasSuffix(name, ".json") {
				return fmt.Errorf("master key missing while encrypted secret record %q exists; refusing to replace the key", name)
			}
			if !strings.HasSuffix(name, ".secret") {
				continue
			}
			data, err := readRootedSecretFile(root, filepath.Join(dir, name), maxSecretEnvelopeSize)
			if err != nil {
				return fmt.Errorf("cannot verify legacy secret %q before creating master key: %w", name, err)
			}
			if bytes.HasPrefix(bytes.TrimSpace(data), []byte(legacyEncryptedPrefix)) {
				return fmt.Errorf("master key missing while legacy encrypted secret record %q exists; refusing to replace the key", name)
			}
		}
		if errors.Is(readErr, io.EOF) {
			return nil
		}
	}
}

func publishMasterKey(root *os.Root, dir, path string, key []byte) ([]byte, error) {
	tempPath, file, err := createMasterKeyTemp(root, dir)
	if err != nil {
		return nil, err
	}
	tempPresent := true
	defer func() {
		if tempPresent {
			_ = root.Remove(tempPath)
		}
	}()
	if _, err := file.Write(key); err != nil {
		_ = file.Close()
		return nil, fmt.Errorf("write master key: %w", err)
	}
	if err := file.Sync(); err != nil {
		_ = file.Close()
		return nil, fmt.Errorf("sync master key: %w", err)
	}
	if err := file.Close(); err != nil {
		return nil, fmt.Errorf("close master key: %w", err)
	}
	linkErr := root.Link(tempPath, path)
	if linkErr != nil && !errors.Is(linkErr, os.ErrExist) {
		return nil, fmt.Errorf("publish master key: %w", linkErr)
	}
	if err := root.Remove(tempPath); err != nil {
		return nil, fmt.Errorf("remove master key staging file: %w", err)
	}
	tempPresent = false
	if errors.Is(linkErr, os.ErrExist) {
		key, err = readMasterKey(root, path)
		if err != nil {
			return nil, err
		}
	}
	if err := syncMasterKeyDirectory(root, dir); err != nil {
		return nil, fmt.Errorf("sync master key directory after publish: %w", err)
	}
	if err := ensureSecretDirectory(root, false); err != nil {
		return nil, fmt.Errorf("verify master key directory after publish: %w", err)
	}
	confirmed, err := readMasterKey(root, path)
	if err != nil || !bytes.Equal(key, confirmed) {
		return nil, fmt.Errorf("master key changed during publish: %w", errors.Join(err, errors.New("master key identity must remain unchanged")))
	}
	return append([]byte(nil), key...), nil
}

func createMasterKeyTemp(root *os.Root, dir string) (string, *os.File, error) {
	for range 8 {
		suffix := make([]byte, 12)
		if _, err := rand.Read(suffix); err != nil {
			return "", nil, err
		}
		path := filepath.Join(dir, "."+masterKeyName+"."+base64.RawURLEncoding.EncodeToString(suffix)+".tmp")
		file, err := root.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if errors.Is(err, os.ErrExist) {
			continue
		}
		if err != nil {
			return "", nil, fmt.Errorf("create master key temp file: %w", err)
		}
		return path, file, nil
	}
	return "", nil, errors.New("create master key temp file: exhausted unique names")
}

func readMasterKey(root *os.Root, path string) ([]byte, error) {
	data, err := readRootedSecretFile(root, path, masterKeySize)
	if err != nil {
		return nil, err
	}
	if len(data) != masterKeySize {
		return nil, fmt.Errorf("master key %s has invalid length %d", path, len(data))
	}
	return append([]byte(nil), data...), nil
}
