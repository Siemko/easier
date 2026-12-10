package runtime

import (
	"bytes"
	"encoding/json"
	"io"
	"os"
	"strings"
	"sync"
	"time"
)

// maxLogLineBytes bounds how much of an unterminated line is buffered before
// it is emitted as its own entry.
const maxLogLineBytes = 512 * 1024

// logSink appends a child process's output to runtime.log as JSON lines
// ({"ts","stream","message"}), redacting secret values. Both stdout and stderr
// share one file handle, so all writes are serialized by mu.
type logSink struct {
	mu       sync.Mutex
	f        *os.File
	redactor *strings.Replacer
	streams  []*logStream
}

type logStream struct {
	sink *logSink
	name string
	buf  []byte
}

// openLogSink opens path for appending. If the file cannot be opened the sink
// still works but discards output, so a logging failure never blocks the app.
func openLogSink(path string, redactor *strings.Replacer) *logSink {
	s := &logSink{redactor: redactor}
	if f, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644); err == nil {
		s.f = f
	}
	return s
}

// Stream returns a writer that splits its input on newlines and records each
// line under the given stream name.
func (s *logSink) Stream(name string) io.Writer {
	st := &logStream{sink: s, name: name}
	s.mu.Lock()
	s.streams = append(s.streams, st)
	s.mu.Unlock()
	return st
}

func (st *logStream) Write(p []byte) (int, error) {
	s := st.sink
	s.mu.Lock()
	defer s.mu.Unlock()

	st.buf = append(st.buf, p...)
	start := 0
	for {
		i := bytes.IndexByte(st.buf[start:], '\n')
		if i < 0 {
			break
		}
		s.writeLineLocked(st.name, st.buf[start:start+i])
		start += i + 1
	}
	st.buf = st.buf[:copy(st.buf, st.buf[start:])]
	if len(st.buf) >= maxLogLineBytes {
		s.writeLineLocked(st.name, st.buf)
		st.buf = st.buf[:0]
	}
	return len(p), nil
}

func (s *logSink) writeLineLocked(stream string, line []byte) {
	if s.f == nil {
		return
	}
	msg := strings.TrimSuffix(string(line), "\r")
	if s.redactor != nil {
		msg = s.redactor.Replace(msg)
	}
	entry, err := json.Marshal(map[string]string{
		"ts":      time.Now().UTC().Format(time.RFC3339),
		"stream":  stream,
		"message": msg,
	})
	if err != nil {
		return
	}
	_, _ = s.f.Write(append(entry, '\n'))
}

// Close flushes any partial final lines and closes the file. It must only be
// called once the process's output has been fully copied (after cmd.Wait).
func (s *logSink) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, st := range s.streams {
		if len(st.buf) > 0 {
			s.writeLineLocked(st.name, st.buf)
			st.buf = nil
		}
	}
	if s.f == nil {
		return nil
	}
	err := s.f.Close()
	s.f = nil
	return err
}
