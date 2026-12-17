/*
 * N-API shim exposing the kernel's SO_PEERCRED for an accepted AF_UNIX socket.
 *
 * The approval broker runs under its own uid and must attribute the process on
 * the other end of the socket. Node has no portable API for peer credentials,
 * and no /proc lookup proves which process owns an accepted socket, so this
 * asks the kernel directly. Build: scripts/build-cli-native-addon.mjs.
 */
#define _GNU_SOURCE
#include <node_api.h>
#include <sys/socket.h>
#include <sys/types.h>
#include <unistd.h>

static napi_value peer_credentials(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_value undefined;
  if (napi_get_undefined(env, &undefined) != napi_ok) return NULL;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) return undefined;

  int32_t fd = -1;
  if (napi_get_value_int32(env, argv[0], &fd) != napi_ok || fd < 0) return undefined;

  struct ucred cred;
  socklen_t len = sizeof(cred);
  if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &cred, &len) != 0 || len != sizeof(cred)) return undefined;

  napi_value result, uid, gid, pid;
  if (napi_create_object(env, &result) != napi_ok) return undefined;
  if (napi_create_int32(env, (int32_t)cred.uid, &uid) != napi_ok) return undefined;
  if (napi_create_int32(env, (int32_t)cred.gid, &gid) != napi_ok) return undefined;
  if (napi_create_int32(env, (int32_t)cred.pid, &pid) != napi_ok) return undefined;
  if (napi_set_named_property(env, result, "uid", uid) != napi_ok) return undefined;
  if (napi_set_named_property(env, result, "gid", gid) != napi_ok) return undefined;
  if (napi_set_named_property(env, result, "pid", pid) != napi_ok) return undefined;
  return result;
}

static napi_value init(napi_env env, napi_value exports) {
  napi_value fn;
  if (napi_create_function(env, "peerCredentials", NAPI_AUTO_LENGTH, peer_credentials, NULL, &fn) != napi_ok) return exports;
  napi_set_named_property(env, exports, "peerCredentials", fn);
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, init)
