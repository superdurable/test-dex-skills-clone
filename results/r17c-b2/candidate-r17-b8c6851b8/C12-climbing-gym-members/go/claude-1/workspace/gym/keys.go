package gym

import (
	"errors"
	"fmt"
	"hash/fnv"
	"strings"
	"unicode"
)

// CanonicalCard upper-cases and removes all whitespace: " abc-12345" == "ABC-12345".
func CanonicalCard(card string) string {
	var b strings.Builder
	for _, r := range card {
		if !unicode.IsSpace(r) {
			b.WriteRune(unicode.ToUpper(r))
		}
	}
	return b.String()
}

// InstanceKey is the AttributeMap instance name (non-empty, no "/").
func InstanceKey(card string) (string, error) {
	c := CanonicalCard(card)
	if c == "" {
		return "", errors.New("empty card number")
	}
	c = strings.ReplaceAll(c, "%", "%25")
	return strings.ReplaceAll(c, "/", "%2F"), nil
}

func ShardOf(card string) int {
	h := fnv.New32a()
	h.Write([]byte(CanonicalCard(card)))
	return int(h.Sum32() % ShardCount)
}

func EntryKey(seq int64) string { return fmt.Sprintf("%012d", seq) }

func GymFlowID(gymID string) string { return "gym." + gymID }
func ShardFlowID(gymID string, shard int) string {
	return fmt.Sprintf("gym.%s.members.%02d", gymID, shard)
}
func SegmentFlowID(gymID, month string) string { return "gym." + gymID + ".log." + month }
