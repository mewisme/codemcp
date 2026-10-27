package skills

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"

	"go.mewis.me/codemcp/internal/instructionpolicy"
)

const CatalogSchemaVersion = 1

type CatalogEntry struct {
	Skill
	Revision string `json:"revision"`
	Bytes    int64  `json:"bytes"`
}

type CatalogManifest struct {
	Schema   int            `json:"schema"`
	Revision string         `json:"revision"`
	Count    int            `json:"count"`
	Skills   []CatalogEntry `json:"skills"`
}

type RevisionLoaded struct {
	Skill       Skill  `json:"skill"`
	Revision    string `json:"revision"`
	Bytes       int64  `json:"bytes"`
	Offset      int64  `json:"offset"`
	NextOffset  *int64 `json:"next_offset,omitempty"`
	Content     string `json:"content"`
	Truncated   bool   `json:"truncated"`
	NotModified bool   `json:"not_modified"`
}

func CatalogWithUserForWorkspace(projectRoot, workspaceRoot, home string, policy instructionpolicy.Config) (CatalogManifest, error) {
	values, err := DiscoverWithUserForWorkspace(projectRoot, workspaceRoot, home, policy)
	if err != nil {
		return CatalogManifest{}, err
	}
	return CatalogFromInventory(values)
}

func CatalogFromInventory(values []Skill) (CatalogManifest, error) {
	entries := make([]CatalogEntry, 0, len(values))
	for _, skill := range effectiveSkillInventory(values) {
		revision, size, _, err := readSkillRevision(skill, 0, 0)
		if err != nil {
			return CatalogManifest{}, fmt.Errorf("catalog skill %q (%s): %w", skill.Name, skill.Path, err)
		}
		entries = append(entries, CatalogEntry{Skill: skill, Revision: revision, Bytes: size})
	}
	snapshot := struct {
		Schema int            `json:"schema"`
		Skills []CatalogEntry `json:"skills"`
	}{Schema: CatalogSchemaVersion, Skills: entries}
	data, err := json.Marshal(snapshot)
	if err != nil {
		return CatalogManifest{}, err
	}
	return CatalogManifest{Schema: CatalogSchemaVersion, Revision: sha256Revision(data), Count: len(entries), Skills: entries}, nil
}

func LoadRevisionWithUser(workspaceRoot, home, name string, maxBytes int, ifChanged string, policy instructionpolicy.Config) (RevisionLoaded, error) {
	values, err := DiscoverWithUser(workspaceRoot, home, policy)
	if err != nil {
		return RevisionLoaded{}, err
	}
	return LoadRevisionFromInventory(values, name, maxBytes, ifChanged)
}

func LoadRevisionFromInventory(values []Skill, name string, maxBytes int, ifChanged string) (RevisionLoaded, error) {
	return LoadRevisionChunkFromInventory(values, name, maxBytes, 0, ifChanged, "")
}

func LoadRevisionChunkFromInventory(values []Skill, name string, maxBytes int, offset int64, ifChanged, expectedRevision string) (RevisionLoaded, error) {
	if strings.TrimSpace(name) == "" {
		return RevisionLoaded{}, errors.New("skill name is required")
	}
	if maxBytes <= 0 || maxBytes > 500_000 {
		return RevisionLoaded{}, errors.New("max_bytes must be between 1 and 500000")
	}
	if offset < 0 || offset > int64(^uint64(0)>>1)-int64(maxBytes)-utf8.UTFMax {
		return RevisionLoaded{}, errors.New("skill offset is out of range")
	}
	if err := validateRevision(ifChanged); err != nil {
		return RevisionLoaded{}, fmt.Errorf("if_changed: %w", err)
	}
	if err := validateRevision(expectedRevision); err != nil {
		return RevisionLoaded{}, fmt.Errorf("expected_revision: %w", err)
	}
	if offset != 0 && expectedRevision == "" {
		return RevisionLoaded{}, errors.New("expected_revision is required for nonzero offsets")
	}
	if offset != 0 && ifChanged != "" || ifChanged != "" && expectedRevision != "" {
		return RevisionLoaded{}, errors.New("if_changed is only valid for an initial load without expected_revision")
	}
	for _, skill := range effectiveSkillInventory(values) {
		if skill.Name != name {
			continue
		}
		revision, size, content, err := readSkillRevision(skill, offset, maxBytes)
		if err != nil {
			return RevisionLoaded{}, fmt.Errorf("load skill %q (%s): %w", skill.Name, skill.Path, err)
		}
		if expectedRevision != "" && expectedRevision != revision {
			return RevisionLoaded{}, fmt.Errorf("skill %q revision changed: expected %s, found %s", name, expectedRevision, revision)
		}
		result := RevisionLoaded{Skill: skill, Revision: revision, Bytes: size, Offset: offset}
		if ifChanged == revision {
			result.NotModified = true
			return result, nil
		}
		if offset > size || offset == size && offset != 0 {
			return RevisionLoaded{}, fmt.Errorf("skill %q offset %d exceeds content bounds", name, offset)
		}
		end := 0
		for end < len(content) && end < maxBytes {
			r, width := utf8.DecodeRune(content[end:])
			if r == utf8.RuneError && width == 1 {
				return RevisionLoaded{}, errors.New("skill content is not valid UTF-8 at the requested offset")
			}
			if end+width > maxBytes {
				break
			}
			end += width
		}
		if end == 0 && size > offset {
			return RevisionLoaded{}, errors.New("max_bytes is too small for the next UTF-8 rune")
		}
		result.Content = string(content[:end])
		next := offset + int64(end)
		result.Truncated = offset != 0 || next < size
		if next < size {
			result.NextOffset = &next
		}
		return result, nil
	}
	return RevisionLoaded{}, errors.New("unknown project skill: " + name)
}

func effectiveSkillInventory(values []Skill) []Skill {
	result := make([]Skill, 0, len(values)+len(builtinSkillCatalog))
	seen := map[string]bool{}
	for _, skill := range values {
		if seen[skill.Name] || IsReservedName(skill.Name) {
			continue
		}
		seen[skill.Name] = true
		result = append(result, skill)
	}
	return append(result, BuiltinSkills()...)
}

func validateRevision(value string) error {
	if value == "" {
		return nil
	}
	if !strings.HasPrefix(value, "sha256:") {
		return errors.New("revision must use sha256:<64 lowercase hex digits>")
	}
	return ValidateSkillContentHash(strings.TrimPrefix(value, "sha256:"))
}

func sha256Revision(data []byte) string {
	digest := sha256.Sum256(data)
	return "sha256:" + hex.EncodeToString(digest[:])
}

type skillWindow struct {
	offset   int64
	end      int64
	position int64
	content  []byte
}

func (window *skillWindow) Write(value []byte) (int, error) {
	start := window.position
	window.position += int64(len(value))
	from, to := start, window.position
	if from < window.offset {
		from = window.offset
	}
	if to > window.end {
		to = window.end
	}
	if from < to {
		window.content = append(window.content, value[int(from-start):int(to-start)]...)
	}
	return len(value), nil
}

func readSkillRevision(skill Skill, offset int64, maxBytes int) (string, int64, []byte, error) {
	for attempt := 0; attempt < 3; attempt++ {
		revision, size, content, stable, err := readSkillRevisionAttempt(skill, offset, maxBytes)
		if err != nil {
			return "", 0, nil, err
		}
		if stable {
			return revision, size, content, nil
		}
	}
	return "", 0, nil, errors.New("skill content changed during revision read")
}

func readSkillRevisionAttempt(skill Skill, offset int64, maxBytes int) (string, int64, []byte, bool, error) {
	reader, err := openRevisionReader(skill)
	if err != nil {
		return "", 0, nil, false, err
	}
	defer reader.Close()
	var before os.FileInfo
	if file, ok := reader.(*os.File); ok {
		before, err = file.Stat()
		if err != nil {
			return "", 0, nil, false, err
		}
	}
	hash := sha256.New()
	window := &skillWindow{offset: offset, end: offset + int64(maxBytes) + utf8.UTFMax}
	size, err := io.Copy(io.MultiWriter(hash, window), reader)
	if err != nil {
		return "", 0, nil, false, err
	}
	if file, ok := reader.(*os.File); ok {
		if _, err := file.Seek(0, io.SeekStart); err != nil {
			return "", 0, nil, false, err
		}
		verify := sha256.New()
		verifiedSize, err := io.Copy(verify, file)
		if err != nil {
			return "", 0, nil, false, err
		}
		after, err := file.Stat()
		if err != nil {
			return "", 0, nil, false, err
		}
		current, err := os.Lstat(skill.Path)
		if err != nil {
			return "", 0, nil, false, err
		}
		if !current.Mode().IsRegular() || !os.SameFile(before, after) || !os.SameFile(after, current) || before.Size() != after.Size() || !before.ModTime().Equal(after.ModTime()) || size != verifiedSize || !equalHash(hash.Sum(nil), verify.Sum(nil)) {
			return "", 0, nil, false, nil
		}
	}
	return "sha256:" + hex.EncodeToString(hash.Sum(nil)), size, window.content, true, nil
}

func equalHash(a, b []byte) bool {
	return sha256.Size == len(a) && sha256.Size == len(b) && string(a) == string(b)
}

func openRevisionReader(skill Skill) (io.ReadCloser, error) {
	if IsBuiltin(skill) {
		for _, builtin := range builtinSkillCatalog {
			if builtin.skill.Name == skill.Name {
				return io.NopCloser(strings.NewReader(builtin.content)), nil
			}
		}
	}
	if !filepath.IsAbs(skill.Path) || filepath.Clean(skill.Path) != skill.Path || filepath.Base(skill.Path) != "SKILL.md" {
		return nil, errors.New("skill path must be an absolute canonical SKILL.md path")
	}
	directory := filepath.Dir(skill.Path)
	info, err := os.Lstat(directory)
	if err != nil {
		return nil, err
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return nil, errors.New("skill directory must be a real non-symlink directory")
	}
	root, err := os.OpenRoot(directory)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	info, err = root.Lstat("SKILL.md")
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 {
		return nil, errors.New("skill file is not a regular non-symlink file")
	}
	file, err := root.Open("SKILL.md")
	if err != nil {
		return nil, err
	}
	opened, err := file.Stat()
	if err != nil || !opened.Mode().IsRegular() || !os.SameFile(info, opened) {
		file.Close()
		return nil, errors.New("skill file changed while opening")
	}
	return file, nil
}
