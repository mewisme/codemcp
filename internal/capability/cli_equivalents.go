package capability

import "strings"

func equivalentCLIPath(path string) string {
	path = NormalizePath(path)
	switch {
	case path == "runtime up", path == "runtime down", path == "runtime restart",
		path == "runtime status", path == "runtime logs", path == "runtime doctor",
		path == "runtime logs follow", path == "runtime logs path", path == "runtime logs clear":
		return strings.TrimPrefix(path, "runtime ")
	case path == "transport list", path == "transport endpoints",
		path == "transport http status", path == "transport http endpoints",
		path == "transport cloudflare status", path == "transport cloudflare endpoints":
		return "network endpoints"
	case strings.HasPrefix(path, "transport openai "):
		return "tunnel " + strings.TrimPrefix(path, "transport openai ")
	case path == "transport http serve":
		return "mcp http"
	case strings.HasPrefix(path, "transport http auth "):
		if path == "transport http auth rotate" {
			return "auth mcp create"
		}
		return "auth mcp " + strings.TrimPrefix(path, "transport http auth ")
	case strings.HasPrefix(path, "transport cloudflare auth "):
		if path == "transport cloudflare auth rotate" {
			return "auth cloudflare create"
		}
		return "auth cloudflare " + strings.TrimPrefix(path, "transport cloudflare auth ")
	case strings.HasPrefix(path, "transport http exposure "), strings.HasPrefix(path, "transport http security "):
		return "http " + strings.TrimPrefix(path, "transport http ")
	case strings.HasPrefix(path, "transport http enable"), strings.HasPrefix(path, "transport http disable"), strings.HasPrefix(path, "transport http port"):
		return "http mcp " + strings.TrimPrefix(path, "transport http ")
	case strings.HasPrefix(path, "transport cloudflare quick "), strings.HasPrefix(path, "transport cloudflare managed "):
		switch path {
		case "transport cloudflare quick enable", "transport cloudflare quick disable",
			"transport cloudflare managed enable", "transport cloudflare managed disable",
			"transport cloudflare managed token env", "transport cloudflare managed token set", "transport cloudflare managed token remove":
			return "config set"
		}
	}
	return path
}
