package travel

import (
	"bufio"
	"io"
	"strings"
)

type sseReader struct{ sc *bufio.Scanner }

func newSSE(r io.Reader) *sseReader {
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 64<<10), 4<<20)
	return &sseReader{sc: sc}
}

// next returns the data of the next event.
func (r *sseReader) next() (string, error) {
	for r.sc.Scan() {
		line := r.sc.Text()
		if strings.HasPrefix(line, "data:") {
			return strings.TrimSpace(strings.TrimPrefix(line, "data:")), nil
		}
	}
	if err := r.sc.Err(); err != nil {
		return "", err
	}
	return "", io.EOF
}
