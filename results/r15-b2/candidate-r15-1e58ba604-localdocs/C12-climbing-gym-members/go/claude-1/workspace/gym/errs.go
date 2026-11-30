package gym

import (
	"errors"

	"github.com/superdurable/dex/sdk-go/dex"
	"google.golang.org/grpc/codes"
)

func dexResourceExhausted(err error) bool {
	var se *dex.ServiceError
	return errors.As(err, &se) && se.Code == codes.ResourceExhausted
}
