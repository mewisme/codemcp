package desktoptransport

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"

	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
)

const maxTransportFrameBytes = desktopprotocol.MaxFrameBytes + desktopprotocol.MaxCredentialBytes + 2048

type wireFrame struct {
	Auth     string                   `json:"auth,omitempty"`
	Envelope desktopprotocol.Envelope `json:"envelope"`
}

func readWireFrame(reader io.Reader) (wireFrame, error) {
	var length uint32
	if err := binary.Read(reader, binary.BigEndian, &length); err != nil {
		return wireFrame{}, err
	}
	if length == 0 || length > maxTransportFrameBytes {
		return wireFrame{}, fmt.Errorf("desktop transport frame exceeds %d-byte limit", maxTransportFrameBytes)
	}
	data := make([]byte, int(length))
	if _, err := io.ReadFull(reader, data); err != nil {
		return wireFrame{}, err
	}
	var frame wireFrame
	if err := json.Unmarshal(data, &frame); err != nil {
		return wireFrame{}, errors.New("desktop transport frame is malformed")
	}
	if len(frame.Auth) > desktopprotocol.MaxCredentialBytes {
		return wireFrame{}, errors.New("desktop transport credential is oversized")
	}
	encoded, err := desktopprotocol.EncodeFrame(frame.Envelope)
	if err != nil {
		return wireFrame{}, err
	}
	frame.Envelope, err = desktopprotocol.DecodeFrame(encoded)
	if err != nil {
		return wireFrame{}, err
	}
	return frame, nil
}

func writeWireFrame(writer io.Writer, frame wireFrame) error {
	if len(frame.Auth) > desktopprotocol.MaxCredentialBytes {
		return errors.New("desktop transport credential is oversized")
	}
	encoded, err := desktopprotocol.EncodeFrame(frame.Envelope)
	if err != nil {
		return err
	}
	if frame.Envelope, err = desktopprotocol.DecodeFrame(encoded); err != nil {
		return err
	}
	data, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	if len(data) == 0 || len(data) > maxTransportFrameBytes {
		return fmt.Errorf("desktop transport frame exceeds %d-byte limit", maxTransportFrameBytes)
	}
	// #nosec G115 -- len(data) is bounded above by maxTransportFrameBytes before conversion.
	if err := binary.Write(writer, binary.BigEndian, uint32(len(data))); err != nil {
		return err
	}
	_, err = writer.Write(data)
	return err
}
