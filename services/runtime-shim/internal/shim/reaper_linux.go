//go:build linux

package shim

import (
	"syscall"
	"unsafe"
)

const (
	pAll     = 0          // P_ALL
	wNoWait  = 0x01000000 // WNOWAIT: look at the child, leave it waitable
	siPidOff = 16         // offset of si_pid in siginfo_t on 64-bit; 12 on 32-bit
)

// nextZombie returns the pid of a child of this process that has exited and was not waited for, without collecting
// it; 0 when there is none (or no children at all).
func nextZombie() int {
	var info [128]byte // siginfo_t; si_pid stays 0 when nothing is waitable
	if _, _, errno := syscall.Syscall6(syscall.SYS_WAITID, pAll, 0, uintptr(unsafe.Pointer(&info[0])),
		syscall.WEXITED|syscall.WNOHANG|wNoWait, 0, 0); errno != 0 {
		return 0
	}
	off := siPidOff
	if unsafe.Sizeof(uintptr(0)) == 4 {
		off = 12
	}
	return int(*(*int32)(unsafe.Pointer(&info[off])))
}
