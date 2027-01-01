// Standalone image runner. No shell, flags from argv, or compiler entrypoints.
#include <chrono>
#include <cinttypes>
#include <cstdlib>
#include <cstdio>
#include <filesystem>
#include <memory>
#include <string>
#include <string_view>
#include <vector>

#include "include/libplatform/libplatform.h"
#include "include/v8.h"
#include "src/compiler/turbolight-module.h"
#include "src/compiler/turbolight-region.h"
#include "src/compiler/turbolight-trace.h"
#include "src/heap/array-buffer-sweeper.h"
#include "src/heap/heap.h"
#include "src/objects/deoptimization-data-inl.h"
#include "src/objects/bytecode-array-inl.h"
#include <sys/mman.h>
#include <unistd.h>

namespace {
using namespace v8;
using Clock = std::chrono::steady_clock;
using Region = i::compiler::TurbolightRegion;
using Trace = i::compiler::TurbolightTrace;

class PrivateStorage {
 public:
  explicit PrivateStorage(Isolate* isolate) : isolate_(isolate) {
    CHECK_NULL(isolate_->GetData(Region::kSlot));
    if (std::getenv("TURBOLIGHT_NO_REGION")) return;
    void* base = mmap(nullptr, Region::kCapacity, PROT_READ | PROT_WRITE,
                      MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    if (base == MAP_FAILED) return;
    region_.base = base;
    region_.capacity = Region::kCapacity;
    isolate_->SetData(Region::kSlot, &region_);
  }

  ~PrivateStorage() {
    isolate_->SetData(Region::kSlot, nullptr);
    if (region_.capacity) munmap(region_.base, region_.capacity);
  }

  void Reset() { region_ = Region{region_.base, region_.capacity}; }

  void Trim() {
    constexpr uint32_t keep = 512 * 1024;
    static_assert(Region::kCapacity > keep);
    if (region_.peak > keep) {
      idle_countdown_ = 8;
    } else if (idle_countdown_ && --idle_countdown_ == 0) {
      madvise(static_cast<char*>(region_.base) + keep,
              region_.capacity - keep, MADV_DONTNEED);
    }
  }

  void Report() const {
    if (region_.capacity && !region_.peak) return;
    long resident = 0;
    if (region_.capacity) {
      long page = sysconf(_SC_PAGESIZE);
      std::vector<unsigned char> pages((region_.capacity + page - 1) / page);
      if (mincore(region_.base, region_.capacity, pages.data())) {
        resident = -1;
      } else {
        for (auto state : pages) resident += (state & 1) * page;
      }
    }
    std::fprintf(stderr, "region_reserved=%u peak_bytes=%u resident_bytes=%ld "
                 "success=%u full=%u budget=%u stack=%u invalid=%u "
                 "buffers=%u restarts=%u zeroed=%u\n",
                 region_.capacity, region_.peak ? region_.peak - Region::kStart : 0,
                 resident, region_.counts[Region::kSuccess], region_.counts[Region::kFull],
                 region_.counts[Region::kBudget], region_.counts[Region::kStack],
                 region_.counts[Region::kInvalid], region_.buffers, region_.restarts,
                 region_.zeroed);
  }

 private:
  Isolate* isolate_;
  Region region_;
  int idle_countdown_ = 0;
};

void ImportMeta(Local<Context> context, Local<Module> module, Local<Object> meta) {
  auto* isolate = Isolate::GetCurrent();
  auto source = i::Cast<i::SourceTextModule>(*Utils::OpenHandle(*module));
  auto name = i::handle(source->GetScript()->name(),
                        reinterpret_cast<i::Isolate*>(isolate));
  meta->CreateDataProperty(context, String::NewFromUtf8Literal(isolate, "url"),
                           Utils::ToLocal(name)).Check();
}

bool WriteLine(std::FILE* stream, std::string_view text) {
  return std::fwrite(text.data(), 1, text.size(), stream) == text.size() &&
         std::fputc('\n', stream) != EOF;
}

bool Run(Local<Context> context, int argc, char** argv, bool trace,
         i::compiler::TurbolightImage& image, Clock::duration read_time) {
  auto* isolate = Isolate::GetCurrent();
  auto* engine = reinterpret_cast<i::Isolate*>(isolate);
  PrivateStorage storage(isolate);
  if (trace) std::fprintf(stderr, "flags=%08x\n", i::FlagList::Hash());
  const auto start = Clock::now();
  std::string path = std::filesystem::absolute(argv[0]).lexically_normal();
  Local<String> name;
  if (!String::NewFromUtf8(isolate, path.c_str()).ToLocal(&name)) return false;
  ScriptOrigin origin(name, 0, 0, false, -1, Local<Value>(), false, false, true,
                      PrimitiveArray::New(isolate, 0));
  Local<Object> instance;
  Local<Function> entry;
  int init_native = -1;
  if (!InstantiateTurbolightImage(context, image, name, origin, &instance, &entry,
                                   &init_native))
    return false;
  const bool frozen = image.frozen;
  Local<String> live_member;
  if (image.direct && argc > 2 &&
      !String::NewFromUtf8(isolate, image.member.data(), NewStringType::kNormal,
                           static_cast<int>(image.member.size())).ToLocal(&live_member))
    return false;
  image = {};  // Native code and bytecode are owned by V8 after installation.
  // An entry reassigned by JS may be a proxy, bound function or builtin.
  auto trace_function = [](Local<Function> value) -> i::Handle<i::JSFunction> {
    auto receiver = Utils::OpenHandle(*value);
    if (!i::IsJSFunction(*receiver)) return {};
    auto fn = i::Cast<i::JSFunction>(receiver);
    return fn->shared()->HasBytecodeArray() ? fn : i::Handle<i::JSFunction>();
  };
  auto initial = trace_function(entry);
  if (trace) {
    std::fprintf(stderr, "intrinsics=%s freeze_us=0\n",
                 frozen ? "frozen" : "compatible");
    if (init_native >= 0) {
      std::fprintf(stderr, "initializer_native=%d\n", init_native);
    }
    if (!initial.is_null() && initial->HasAttachedOptimizedCode(engine)) {
      auto data = initial->code(engine)->deoptimization_data();
      std::fprintf(stderr, "inlinees=%d\n", data->InlinedFunctionCount().value());
    }
    const auto load = read_time + (Clock::now() - start);
    std::fprintf(stderr, "load_us=%lld native=%d\n",
                 static_cast<long long>(std::chrono::duration_cast<
                     std::chrono::microseconds>(load).count()),
                 !initial.is_null() && initial->HasAttachedOptimizedCode(engine));
  }
  std::vector<uint8_t> original;
  if (trace && !initial.is_null()) {
    auto code = initial->shared()->GetBytecodeArray(engine);
    for (int j = 0; j < code->length(); ++j) original.push_back(code->get(j));
  }
  // Each JSON argument array is another call on the same module instance.
  for (int n = 1; n < argc || n == 1; ++n) {
    HandleScope call_scope(isolate);
    Local<String> json;
    Local<Value> args;
    if (!String::NewFromUtf8(isolate, n < argc ? argv[n] : "[]").ToLocal(&json) ||
        !JSON::Parse(context, json).ToLocal(&args)) return false;
    if (!args->IsArray() || args.As<Array>()->Length() > 65535) {
      isolate->ThrowError("Expected a JSON array of entry arguments");
      return false;
    }
    std::vector<Local<Value>> values(args.As<Array>()->Length());
    for (uint32_t j = 0; j < values.size(); ++j) {
      if (!args.As<Array>()->Get(context, j).ToLocal(&values[j])) return false;
    }
    auto target = entry;
    if (n > 1 && !live_member.IsEmpty() &&
        !ReadTurbolightEntry(context, instance, live_member, &target)) return false;
    auto* recovery = Trace::current;
    const char* dispatch = "other";
    if (recovery) {
      auto fn = trace_function(target);
      *recovery = {fn, n};
      if (!fn.is_null()) {
        if (fn->ActiveTierIsTurbofan(engine)) dispatch = "turbofan";
        else if (fn->ActiveTierIsIgnition(engine)) dispatch = "ignition";
      }
    }
    Local<Value> result;
    // A bump-pointer delta is meaningful only within one allocation area.
    // Sample outside the timer. Never infer zero from a GC or a refill.
    auto& area = engine->isolate_data()->new_allocation_info();
    auto epoch = engine->heap()->gc_count();
    auto top = trace ? area.top() : 0;
    auto limit = trace ? area.limit() : 0;
    auto* buffers = engine->heap()->array_buffer_sweeper();
    auto buffer_bytes = trace ? buffers->GetBytes() : 0;
    storage.Reset();
    auto before = Clock::now();
    if (!target->Call(context, instance, static_cast<int>(values.size()),
                     values.data()).ToLocal(&result)) return false;
    if (result->IsPromise()) {
      auto promise = result.As<Promise>();
      promise->MarkAsHandled();
      isolate->PerformMicrotaskCheckpoint();
      if (promise->State() == Promise::kPending) {
        isolate->ThrowError("Entry promise pending after draining microtasks");
        return false;
      }
      result = promise->Result();
      if (promise->State() == Promise::kRejected) {
        isolate->ThrowException(result);
        return false;
      }
    }
    storage.Trim();
    if (trace) {
      auto elapsed = std::chrono::duration_cast<std::chrono::nanoseconds>(
          Clock::now() - before).count();
      if (recovery) {
        std::fprintf(stderr, "call=%d dispatch=%s deopts=%zu\n",
                     n, dispatch, recovery->deopts);
        *recovery = {};
      }
      std::fprintf(stderr, "array_buffer_before=%" PRIu64 " array_buffer_after=%" PRIu64 "\n",
                   buffer_bytes, buffers->GetBytes());
      storage.Report();
      if (top && limit == area.limit() && area.top() >= top &&
          engine->heap()->gc_count() == epoch) {
        std::fprintf(stderr, "young_bytes=%zu\n", static_cast<size_t>(area.top() - top));
      } else {
        std::fprintf(stderr, "young_bytes=unknown\n");
      }
      auto fn = trace_function(target);
      bool same = target == entry && !fn.is_null();
      if (same) {
        auto code = fn->shared()->GetBytecodeArray(engine);
        same = original.size() == static_cast<size_t>(code->length());
        for (int j = 0; same && j < code->length(); ++j) {
          same = original[j] == code->get(j);
        }
      }
      std::fprintf(stderr, "call_ns=%lld native=%d feedback=%d unchanged=%d\n",
                   static_cast<long long>(elapsed),
                   !fn.is_null() && fn->HasAttachedOptimizedCode(engine),
                   !fn.is_null() && fn->has_feedback_vector(),
                   same);
    }
    // Utf8Value catches conversion errors internally. Let the outer TryCatch
    // receive any exception from user code before encoding the primitive.
    Local<String> value;
    if (!result->ToString(context).ToLocal(&value)) return false;
    String::Utf8Value text(isolate, value);
    if (!*text || !WriteLine(stdout, text.as_view())) return false;
  }
  return true;
}
}  // namespace

int main(int argc, char** argv) {
  const bool detailed = argc > 1 && std::string_view(argv[1]) == "--trace";
  const bool trace = detailed || (argc > 1 && std::string_view(argv[1]) == "--timing");
  const int first = trace ? 2 : 1;
  if (argc <= first) {
    std::fprintf(stderr, "usage: tlrun [--trace|--timing] app.tli [JSON-array ...]\n");
    return 2;
  }
  // Validate the envelope and native headers before choosing a snapshot.
  // Keep the parsed sections so a changed file cannot switch the profile.
  const auto read_start = Clock::now();
  i::compiler::TurbolightImage image;
  std::string error;
  if (!image.Read(argv[first], &error)) {
    std::fprintf(stderr, "%s\n", error.c_str());
    return 1;
  }
  const auto read_time = Clock::now() - read_start;
  auto snapshot = std::filesystem::path(argv[0]).parent_path() /
      (image.frozen ? "snapshot_frozen.bin" : "snapshot_blob.bin");
  std::error_code ec;
  if (!std::filesystem::is_regular_file(snapshot, ec)) {
    std::fprintf(stderr, "Missing Turbolight snapshot: %s\n", snapshot.c_str());
    return 1;
  }
  v8::V8::SetFlagsFromString("--no-sparkplug --no-maglev --no-turbofan "
                             "--no-use-ic --no-concurrent-recompilation "
                             "--regexp-interpret-all --sandbox-prohibit-insecure-mode");
  if (!v8::V8::InitializeICUDefaultLocation(argv[0])) return 1;
  v8::V8::InitializeExternalStartupDataFromFile(snapshot.c_str());
  auto platform = v8::platform::NewDefaultPlatform();
  v8::V8::InitializePlatform(platform.get());
  v8::V8::Initialize();
  std::unique_ptr<v8::ArrayBuffer::Allocator> allocator(
      v8::ArrayBuffer::Allocator::NewDefaultAllocator());
  v8::Isolate::CreateParams params;
  params.array_buffer_allocator = allocator.get();
  const auto startup = Clock::now();
  auto* isolate = v8::Isolate::New(params);
  bool ok;
  {
    v8::Isolate::Scope scope(isolate);
    v8::HandleScope handles(isolate);
    isolate->SetHostInitializeImportMetaObjectCallback(ImportMeta);
    auto context = v8::Context::New(isolate);
    v8::Context::Scope entered(context);
    v8::TryCatch caught(isolate);
    if (trace) {
      auto us = std::chrono::duration_cast<std::chrono::microseconds>(
          Clock::now() - startup).count();
      std::fprintf(stderr, "isolate_context_us=%lld\n", static_cast<long long>(us));
    }
    Trace recovery;
    if (detailed) Trace::current = &recovery;
    ok = Run(context, argc - first, argv + first, trace, image, read_time);
    Trace::current = nullptr;
    // Catch buffered errors without forcing a syscall between measured calls.
    if (std::fflush(stdout) != 0 || std::ferror(stdout)) {
      std::fputs("Cannot write Turbolight result to stdout\n", stderr);
      ok = false;
    }
    if (!ok && caught.HasCaught()) {
      v8::String::Utf8Value exception(isolate, caught.Exception());
      WriteLine(stderr, *exception ? exception.as_view() : "Application failed");
    }
  }
  isolate->Dispose();
  v8::V8::Dispose();
  v8::V8::DisposePlatform();
  return ok ? 0 : 1;
}
